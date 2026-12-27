import copy
import datetime
import json
from dataclasses import dataclass, field
from zoneinfo import ZoneInfo

from django.core.serializers.json import DjangoJSONEncoder
from django.db import transaction
from django.db.models import F, Q
from rest_framework import status
from rest_framework import viewsets
from rest_framework.views import APIView
from rest_framework.decorators import action, api_view, permission_classes
from rest_framework.exceptions import MethodNotAllowed, NotFound, PermissionDenied, ValidationError
from rest_framework.permissions import AllowAny
from rest_framework.response import Response

from apps.events.models import Event, Condition
from apps.events.open511 import build_event_description
from apps.events.permissions import EventServiceAreaPermission, get_user_service_areas
from apps.events.serializers import EventSerializer, EventHistorySerializer, EventDiffSerializer, ConditionSerializer
from apps.organizations.models import ServiceArea
from apps.segments.models import Segment, ChainUp
from apps.shared import tz_finder
from apps.shared.serializers import ReadOnly
from apps.users.permissions import IsApprover, IsSuperuser, IsVerifiedUser
from .enums import EventType
from .helpers import get_default_next_update, get_chainup_next_update, get_reconfirm_next_update
from .models import Note, TrafficImpact
from .serializers import NoteSerializer, PendingSerializer, PublicEventSerializer, RcSerializer, ChainUpEventSerializer
from .serializers import AvalancheEventSerializer, TrafficImpactSerializer


@dataclass
class EventPreview:
    """Subset of Event fields for build_event_description (unsaved API payloads)."""
    situation: int = 0
    event_type: str | None = None
    conditions: list = field(default_factory=list)
    start_time: datetime.datetime | None = None
    end_time: datetime.datetime | None = None
    schedules: list = field(default_factory=list)
    delay_amount: int = 0
    delay_unit: str = 'minutes'
    impacts: list = field(default_factory=list)
    restrictions: list = field(default_factory=list)
    additional: str = ''
    segment: Segment | None = None
    start: dict = field(default_factory=dict)
    end: dict | None = None
    chainup: dict | None = None
    last_updated: datetime.datetime | None = None
    next_update: datetime.datetime | None = None
    link: str | None = None

    @classmethod
    def from_payload(cls, data):
        ''' The preview of an unsaved form payload, after move_keys '''

        segment_data = data.get('segment')
        segment = Segment.objects.filter(uuid=segment_data['uuid']).first() if segment_data else None

        chainup_data = data.get('chainup')
        chainup = ChainUp.objects.filter(uuid=chainup_data['uuid']).first() if chainup_data else None

        return cls(
            situation=data.get('situation') or 0,
            event_type=data.get('event_type'),
            conditions=data.get('conditions') or [],
            start_time=parse_preview_datetime(data.get('start_time')),
            end_time=parse_preview_datetime(data.get('end_time')),
            schedules=data.get('schedules') or [],
            delay_amount=data.get('delay_amount') or 0,
            delay_unit=data.get('delay_unit') or 'minutes',
            impacts=data.get('impacts') or [],
            restrictions=data.get('restrictions') or [],
            additional=data.get('additional') or '',
            segment=segment,
            start=data.get('start') or {},
            end=data.get('end'),
            chainup=chainup,
            last_updated=parse_preview_datetime(data.get('last_updated')),
            next_update=parse_preview_datetime(data.get('next_update')),
            link=data.get('link', '')
        )


def parse_preview_datetime(value):
    ''' An ISO datetime from a preview payload, or None if it can't be read '''

    try:
        return datetime.datetime.fromisoformat(value.replace('Z', '+00:00'))
    except (TypeError, ValueError, AttributeError):
        return None


class Events(viewsets.ModelViewSet):
    queryset = Event.last.all().select_related(
        'user',
        'segment',
        'chainup',
    ).defer(
        'segment__geometry',
        'chainup__geometry',
    )
    serializer_class = EventSerializer
    lookup_field = 'id'
    http_method_names = ['get', 'post', 'put', 'patch', 'head', 'options']
    # DBC22-8073: users in an organization
    permission_classes = [IsVerifiedUser]
    public_actions = ('relevant',)  # read by DriveBC

    def get_permissions(self):
        if self.action in self.public_actions:
            return [AllowAny()]

        permissions = super().get_permissions()
        if self.action in ('create', 'update', 'partial_update'):
            permissions.append(EventServiceAreaPermission())

        return permissions

    def list(self, request, *args, **kwargs):
        # DBC22-8073: RIDE reads events/internal, DriveBC events/relevant
        raise MethodNotAllowed(request.method)

    @transaction.atomic
    def create(self, request, *args, **kwargs):
        return super().create(request, *args, **kwargs)

    @transaction.atomic
    def update(self, request, *args, **kwargs):
        # locked before the event is read, so an overlapping save isn't undone
        Event(id=kwargs['id']).lock_versions()
        return super().update(request, *args, **kwargs)

    def save_active(self, event, **changes):
        ''' Save changes to the event's current version, unless it was cleared meanwhile '''

        with transaction.atomic():
            event.lock_versions()
            # duplicated events have several latest approved versions
            versions = Event.current.filter(id=event.id).order_by('-version', '-last_updated')
            event, *duplicates = versions
            active = event.status == 'Active'
            if active:
                for name, value in changes.items():
                    setattr(event, name, value)
            if active or duplicates:  # saving also removes the duplicates
                event.user = self.request.user
                event.save()

        return event

    @action(detail=False, methods=['post'], url_path='description')
    def preview_description(self, request):
        # Builds preview description / IVR from an unsaved form payload.
        # Copied, as key moving below changes it in place
        data = copy.deepcopy(request.data) if isinstance(request.data, dict) else json.loads(json.dumps(request.data))
        serializer = EventSerializer(data=data, partial=True, context={'request': request})  # mutates data via move_keys

        # an avalanche area's event is described at its points, as it will be saved
        try:
            serializer.apply_avalanche_location(data, preview=True)
        except ValidationError:
            pass

        preview_data = EventPreview.from_payload(data)

        return Response({
            'description': build_event_description(preview_data),
            'ivr': build_event_description(preview_data, ivr=True),
        })

    @action(detail=True)
    def history(self, request, id):
        event = self.get_object()
        queryset = Event.objects.filter(id=event.id)
        serializer = EventHistorySerializer(queryset, many=True, context=self.get_serializer_context())
        return Response(serializer.data)

    @action(detail=True)
    def diffs(self, request, id):
        event = self.get_object()
        queryset = Event.objects.filter(id=event.id)
        serializer = EventDiffSerializer(queryset, many=True, context=self.get_serializer_context())
        return Response(serializer.data)

    def get_relevant(self):
        # cleared bulk rcs/chainups never shown on map page.  exclude() drops
        # only rows that match all three conditions
        return Event.relevant.exclude(
            event_type__in=[EventType.ROAD_CONDITION, EventType.CHAIN_UP],
            from_bulk=True,
            status='Inactive',
        ).select_related(
            'user',
            'segment',
            'chainup',
            'chainup__user',
        ).defer(
            'segment__geometry',
            'chainup__geometry',
        )

    @action(detail=False)
    def relevant(self, request):
        ''' DBC22-8073: public, for DriveBC; approved versions and only the fields it reads '''

        queryset = self.get_relevant().filter(latest_approved=True)
        serializer = PublicEventSerializer(queryset, many=True)
        return Response(serializer.data)

    @action(detail=False)
    def internal(self, request):
        ''' DBC22-8073: relevant events with every detail, for RIDE's map '''

        serializer = EventSerializer(self.get_relevant(), many=True)
        return Response(serializer.data)

    def partial_update(self, request, *args, **kwargs):
        return super().partial_update(request, *args, **kwargs)

def validate_allowed_segments(user, segPks):
    if user.is_superuser:
        return True

    # service areas list segment ids; segPks are segment pks (uuids)
    user_orgs = user.organizations.all()
    user_areas = ServiceArea.objects.filter(organizations__in=user_orgs)
    segment_ids = set()
    for seg_ids_list in user_areas.values_list('segments', flat=True):
        if seg_ids_list:
            segment_ids.update(seg_ids_list)

    allowed_seg_pks = Segment.current.filter(id__in=segment_ids).values_list('pk', flat=True)
    for pk in segPks:
        if pk not in [str(uuid) for uuid in allowed_seg_pks]:
            return False

    return True


class RoadConditions(Events):
    queryset = Event.current.filter(event_type=EventType.ROAD_CONDITION, from_bulk=True).select_related(
        'user',
        'segment',
    ).defer(
        'segment__geometry',
    )
    serializer_class = RcSerializer
    public_actions = ()
    # Events disables list; restore it
    list = viewsets.ModelViewSet.list
    # not inherited: they return every event type, so only events/ has them
    relevant = internal = None

    def get_queryset(self):
        # Defer unused fields in list page for performance
        queryset = super().get_queryset()
        if self.action == 'list':
            # DBC22-8066: reactivating a segment creates a new event, so cleared
            # ones pile up.  The page shows one per segment: the active one
            # ('Active' sorts before 'Inactive'), else the last one cleared: by
            # last_inactivated, as last_updated moves when an older one is edited.
            return queryset.defer('geometry', 'polygon', 'description', 'ivr')\
                .order_by('segment_id', 'status', F('last_inactivated').desc(nulls_last=True), '-last_updated')\
                .distinct('segment_id')

        return queryset

    @action(detail=False, methods=['post'], url_path='clear')
    def clear_rcs(self, request):
        event_pks = request.data.get('eventPks', [])
        if not isinstance(event_pks, list):
            return Response({'error': 'eventPks must be a list'}, status=status.HTTP_400_BAD_REQUEST)

        existing_events = list(self.get_queryset().filter(pk__in=event_pks))
        seg_pks = [str(event.segment_id) for event in existing_events if event.segment_id]
        if not validate_allowed_segments(request.user, seg_pks):
            return Response(
                {'error': 'unauthorized', 'detail': 'Segment outside your service area.'},
                status=status.HTTP_403_FORBIDDEN,
            )

        cleared_events = []
        for event in existing_events:
            event = self.save_active(
                event,
                status='Inactive',
                last_inactivated=datetime.datetime.now(tz=datetime.timezone.utc),
                meta={'source': 'clear_rcs'},
            )
            cleared_events.append(RcSerializer(event, context=self.get_serializer_context()).data)

        return Response({'status': status.HTTP_202_ACCEPTED, 'data': cleared_events}, status=status.HTTP_202_ACCEPTED)

    @action(detail=False, methods=['post'], url_path='confirm')
    def confirm_rcs(self, request):
        event_pks = request.data.get('eventPks', [])
        if not isinstance(event_pks, list):
            return Response({'error': 'eventPks must be a list'}, status=status.HTTP_400_BAD_REQUEST)

        existing_events = list(self.get_queryset().filter(pk__in=event_pks))
        seg_pks = [str(event.segment_id) for event in existing_events if event.segment_id]
        if not validate_allowed_segments(request.user, seg_pks):
            return Response(
                {'error': 'unauthorized', 'detail': 'Segment outside your service area.'},
                status=status.HTTP_403_FORBIDDEN,
            )

        confirmed_events = []
        for event in existing_events:
            event = self.save_active(
                event, next_update=get_default_next_update(), meta={'source': 'confirm_rcs'},
            )
            confirmed_events.append(RcSerializer(event).data)

        return Response({'status': status.HTTP_202_ACCEPTED, 'data': confirmed_events}, status=status.HTTP_202_ACCEPTED)

    @action(detail=False, methods=['post'], url_path='bulk_update')
    def bulk_update_rcs(self, request):
        segPks = request.data.get('segPks', [])
        event_data = request.data.get('eventData', {})
        if not isinstance(segPks, list) or not isinstance(event_data, dict):
            return Response({'error': 'invalid segment_pks or event_data'}, status=status.HTTP_400_BAD_REQUEST)

        if not validate_allowed_segments(request.user, segPks):
            return Response(
                {'error': 'unauthorized', 'detail': 'Segment outside your service area.'},
                status=status.HTTP_403_FORBIDDEN,
            )

        updated_events = []
        errors = []
        for seg_pk in segPks:
            try:
                # one transaction per segment; a failure leaves the others saved
                with transaction.atomic():
                    segment = Segment.objects.get(uuid=seg_pk)
                    segment.lock_versions()  # so overlapping requests don't each create an event

                    # updates the segment's active rc; with none, a new event
                    # (and id) is created
                    existing_event = Event.objects.filter(segment=segment, event_type=EventType.ROAD_CONDITION, latest=True, status='Active').first()

                    # Convert segment geometry to GeoJSON format
                    geometry_geojson = None
                    if segment.geometry:
                        # Create GeoJSON GeometryCollection with the segment's LineString
                        geometry_geojson = {
                            'type': 'GeometryCollection',
                            'geometries': [
                                json.loads(segment.geometry.json)  # Convert LineString to GeoJSON
                            ]
                        }

                    default_event_data = {
                        'id': existing_event.id if existing_event else None,
                        'conditions': event_data.get('conditions', []),
                        'segment': seg_pk,
                        'geometry': geometry_geojson,
                        'location': {
                            'start': {'coords': segment.primary_point.coords},
                            'end': {'coords': segment.secondary_point.coords} if segment.secondary_point else None
                        },
                        'status': 'Active',
                        'meta': {},  # Ensure meta is always a dict
                    }

                    # these values override the client's
                    merged_data = {**event_data, **default_event_data}

                    # Use RcSerializer to validate and save
                    # The serializer will handle user via CurrentUserDefault() and meta via default
                    serializer = RcSerializer(
                        instance=existing_event,
                        data=merged_data,
                        context={'request': request}
                    )

                    if serializer.is_valid():
                        event = serializer.save()
                        updated_events.append(RcSerializer(event, context={'request': request}).data)
                    else:
                        # Log validation errors for debugging
                        print(f"Validation errors for segment {seg_pk}: {serializer.errors}")
                        continue

            except Segment.DoesNotExist:
                # Skip segments that don't exist
                continue

            except ValidationError as exc:
                errors.append(exc.detail)

        # Open511 sync errors from each segment, as one list
        if errors:
            return Response(
                {'open511': [msg for e in errors for msg in e.get('open511', [e])], 'data': updated_events},
                status=status.HTTP_400_BAD_REQUEST,
            )

        return Response({'status': status.HTTP_202_ACCEPTED, 'data': updated_events}, status=status.HTTP_202_ACCEPTED)


class ChainUps(Events):
    queryset = Event.current.filter(event_type=EventType.CHAIN_UP, from_bulk=True).select_related(
        'user',
        'chainup',
    ).defer(
        'chainup__geometry',
    )
    serializer_class = ChainUpEventSerializer
    permission_classes = [IsSuperuser]
    public_actions = ()
    list = viewsets.ModelViewSet.list
    # not inherited: they return every event type, so only events/ has them
    relevant = internal = None

    def lock_chainups(self, chainup_pks):
        '''
        Make overlapping requests for the same chain-ups wait, so they don't
        each create an event; all at once and in id order to avoid deadlocks.
        '''

        for chainup in ChainUp.objects.filter(uuid__in=chainup_pks).order_by('id'):
            chainup.lock_versions()

    @action(detail=False, methods=['post'], url_path='toggle')
    def toggle_chainups(self, request):
        ''' Enable or disable each chain-up as `active` says, or switch it if that isn't sent '''

        chainupPks = request.data.get('chainupPks', [])
        event_data = request.data.get('eventData', {})
        if not isinstance(chainupPks, list) or not isinstance(event_data, dict):
            return Response({'error': 'invalid chainupPks or eventData'}, status=status.HTTP_400_BAD_REQUEST)

        active = request.data.get('active')
        if active not in (None, True, False):
            return Response({'error': 'active must be a boolean'}, status=status.HTTP_400_BAD_REQUEST)

        toggled_events = []
        unchanged_events = []  # someone else already gave it that status
        try:
            with transaction.atomic():
                self.lock_chainups(chainupPks)
                for chainup_pk in chainupPks:
                    try:
                        # The page can have an earlier version, from before someone edited it
                        chainup_id = ChainUp.objects.get(uuid=chainup_pk).id
                        chainup = ChainUp.current.get(id=chainup_id)
                        existing_event = Event.objects.filter(chainup__id=chainup_id, event_type=EventType.CHAIN_UP, latest=True).order_by('-created').first()

                        is_active = bool(existing_event and existing_event.status == 'Active')
                        if active == is_active:  # already done, e.g. by an overlapping request
                            if existing_event:
                                unchanged_events.append(
                                    ChainUpEventSerializer(existing_event, context={'request': request}).data
                                )
                            continue

                        # an active chain-up is cleared on the same event;
                        # otherwise a new event is created
                        next_status = 'Inactive' if is_active else 'Active'

                        geometry_geojson = None
                        if chainup.geometry:
                            geometry_geojson = {
                                'type': 'GeometryCollection',
                                'geometries': [json.loads(chainup.geometry.json)]
                            }

                        default_event_data = {
                            'id': existing_event.id if existing_event and next_status == 'Inactive' else None,
                            'type': EventType.CHAIN_UP.value,
                            'chainup': str(chainup.uuid),
                            'geometry': geometry_geojson,
                            'location': {
                                'start': {'coords': chainup.primary_point.coords},
                                'end': {'coords': chainup.secondary_point.coords} if chainup.secondary_point else None
                            },
                            'status': next_status,
                            'meta': {},
                        }

                        merged_data = {**event_data, **default_event_data}
                        merged_data.setdefault('timing', {})
                        merged_data['timing']['nextUpdate'] = (
                            get_chainup_next_update().isoformat() if next_status == 'Active' else None
                        )

                        # Convert to JSON string and back to dict to ensure proper serialization
                        merged_data = json.loads(json.dumps(merged_data, cls=DjangoJSONEncoder))

                        serializer = ChainUpEventSerializer(
                            instance=existing_event if existing_event and next_status == 'Inactive' else None,
                            data=merged_data,
                            context={'request': request}
                        )

                        if serializer.is_valid():
                            event = serializer.save()
                            toggled_events.append(ChainUpEventSerializer(event, context={'request': request}).data)
                        else:
                            # Log validation errors for debugging
                            print(f"Validation errors for chainup {chainup_pk}: {serializer.errors}")

                    except ChainUp.DoesNotExist:
                        continue
        except ValidationError as exc:
            # Roll back the whole batch and surface the Open511 sync error to the frontend
            return Response(exc.detail, status=status.HTTP_400_BAD_REQUEST)

        return Response(
            {'status': status.HTTP_202_ACCEPTED, 'data': toggled_events, 'unchanged': unchanged_events},
            status=status.HTTP_202_ACCEPTED,
        )

    @action(detail=False, methods=['post'], url_path='reconfirm')
    def reconfirm_chainups(self, request):
        chainupPks = request.data.get('chainupPks', [])
        if not isinstance(chainupPks, list):
            return Response({'error': 'chainupPks must be a list'}, status=status.HTTP_400_BAD_REQUEST)

        reconfirmed_events = []
        try:
            with transaction.atomic():
                self.lock_chainups(chainupPks)
                existing_events = Event.current.filter(chainup_id__in=chainupPks, event_type=EventType.CHAIN_UP)
                for event in existing_events:
                    if event.status != 'Active':
                        continue
                    event = self.save_active(event, next_update=get_chainup_next_update())
                    reconfirmed_events.append(ChainUpEventSerializer(event, context={'request': request}).data)
        except ValidationError as exc:
            # Roll back the whole batch and surface the Open511 sync error to the frontend
            return Response(exc.detail, status=status.HTTP_400_BAD_REQUEST)

        return Response({'status': status.HTTP_202_ACCEPTED, 'data': reconfirmed_events}, status=status.HTTP_202_ACCEPTED)


class AvalancheEvents(viewsets.ReadOnlyModelViewSet):
    '''
    DBC22-7472: active avalanche events for the Avalanche page, linked to an
    avalanche area or not, in the user's service areas.  Approvers only, so
    not a subclass of Events, which lets anyone read.
    '''

    serializer_class = AvalancheEventSerializer
    permission_classes = [IsApprover]
    lookup_field = 'id'

    def get_queryset(self):
        # the latest version, while it or the latest approved one is active
        active = Event.objects.filter(Q(latest=True) | Q(latest_approved=True), status='Active', deleted=False)\
                              .filter(Q(category='Avalanche') | Q(avalanche_area__isnull=False))
        queryset = Event.last.filter(id__in=active.values('id')).select_related(
            'user',
            'segment',
            'chainup',
        ).prefetch_related(
            'user__socialaccount_set',
        ).defer(
            'segment__geometry',
            'chainup__geometry',
        )

        user = self.request.user
        if not user.is_superuser:
            areas = get_user_service_areas(user)
            queryset = queryset.filter(Q(service_area__in=areas) | Q(service_area__parent__in=areas))

        if self.action == 'reconfirm':
            # held until the reconfirmed version is saved
            queryset = queryset.select_for_update(of=('self',))

        return queryset

    @action(detail=True, methods=['post'])
    def reconfirm(self, request, id=None):
        '''
        Record that an approver has checked the event, and move an incident's
        next update forward.  Refused while a change awaits approval, as saving
        would take it out of the approval queue.
        '''

        try:
            with transaction.atomic():
                event = self.get_object()
                if event.status != 'Active':
                    return Response({'detail': 'Only active events can be reconfirmed'},
                                    status=status.HTTP_400_BAD_REQUEST)
                if not event.approved:
                    return Response({'detail': 'Approve or reject the change awaiting approval first'},
                                    status=status.HTTP_400_BAD_REQUEST)

                # incidents managed by end time only, and planned events, keep theirs
                if event.event_type == 'Incident' and event.next_update is not None:
                    event.next_update = get_reconfirm_next_update(event.severity) or event.next_update

                # the time makes a new version even when only the user changes
                now = datetime.datetime.now(tz=datetime.timezone.utc)
                event.user = request.user
                event.meta = {'source': 'reconfirm_avalanche', 'reconfirmed': now.isoformat()}
                event.save()

        except ValidationError as exc:
            # queueing the Open511 sync failed, so nothing is saved
            return Response(exc.detail, status=status.HTTP_400_BAD_REQUEST)

        return Response(self.get_serializer(event).data)


# DBC22-8073: read only; events are created and changed through Events, which
# checks the user's service areas
class Pending(viewsets.ReadOnlyModelViewSet):
    queryset = Event.pending.all().select_related(
        'user',
        'segment',
        'chainup',
    ).defer(
        'segment__geometry',
        'chainup__geometry',
    )
    serializer_class = PendingSerializer
    lookup_field = 'id'
    permission_classes = [IsVerifiedUser]


class Notes(viewsets.ModelViewSet):
    queryset = Note.current.all()
    serializer_class = NoteSerializer
    lookup_field = 'id'
    permission_classes = [IsVerifiedUser]

    @transaction.atomic
    def create(self, request, *args, **kwargs):
        return super().create(request, *args, **kwargs)

    def _check_note_event_permission(self, user, creator_user_id):
        if user.is_superuser or user.is_approver:
            return

        if creator_user_id != user.pk:
            raise PermissionDenied()

    def perform_create(self, serializer):
        event_id = serializer.validated_data['event']

        # version 0 records the event's creator
        creator_user_id = Event.objects.filter(
            id=str(event_id), version=0
        ).values_list('user_id', flat=True).first()

        if creator_user_id is None:
            raise NotFound('Event not found.')

        self._check_note_event_permission(self.request.user, creator_user_id)
        super().perform_create(serializer)

    def perform_update(self, serializer):
        self._check_note_event_permission(self.request.user, serializer.instance.user_id)
        super().perform_update(serializer)

    def perform_destroy(self, instance):
        # DBC22-8073: as for edits, only the note's author or an approver
        self._check_note_event_permission(self.request.user, instance.user_id)
        super().perform_destroy(instance)


class TrafficImpacts(viewsets.ModelViewSet):

    queryset = TrafficImpact.objects.filter(deleted=False)
    serializer_class = TrafficImpactSerializer
    lookup_field = 'id'
    # DBC22-8073: read by the event form; only superusers change them
    permission_classes = [IsSuperuser | (IsVerifiedUser & ReadOnly)]


class Conditions(viewsets.ModelViewSet):
    queryset = Condition.objects.all()
    serializer_class = ConditionSerializer
    # DBC22-8073: read by the event form; only superusers change them
    permission_classes = [IsSuperuser | (IsVerifiedUser & ReadOnly)]


class Closures(APIView):
    ''' View for returning the On Route API equivalent for closed segments. '''

    permission_classes = [AllowAny]

    def get(self, request):

        tlids = set()
        urls = {}

        now = datetime.datetime.now(datetime.timezone.utc)
        # Any incidents, and planned events that have started
        # DBC22-8066: only the two fields used, not each event's geometry
        for event in Event.current.filter(Q(start_time=None) | Q(start_time__lte=now),
                                          impacts__contains=[{"closed": True}]).only('id', 'tlids'):
            # each TLID lists every event closing it
            for tlid in event.tlids or []:  # nullable
                if tlid not in urls:
                    urls[tlid] = set()
                urls[tlid].add(f'{request.scheme}://{request.get_host()}/api/events/{event.id}')
                tlids.add(tlid)

        closures = [{"RESTRICTION_TYPE": "ROAD_CLOSURE",
                     "NETWORK_SEGMENT_ID": tlid,
                     "RESTRICTION_AZIMUTH": -1,
                     "EVENTS": [url for url in urls[tlid]]
                    } for tlid in tlids]
        return Response(closures)


@api_view()
def timezone(request):
    lat = request.query_params.get('lat')
    lng = request.query_params.get('lng')

    if lat is None:
        return Response(status=400, data={'detail': 'Missing required argument lat'})

    if lng is None:
        return Response(status=400, data={'detail': 'Missing required argument lng'})

    try:
        zone = tz_finder.timezone_at(lng=lng, lat=lat)
    except ValueError as e:
        return Response(status=400, data={ 'detail': str(e) })

    return Response(data={ 'timezone': zone })
