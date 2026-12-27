import logging
import re

from datetime import datetime, timezone
from functools import cached_property

from django.contrib.auth import get_user_model
from django.contrib.gis.geos import Point
from django.db.models.manager import BaseManager

from rest_framework import fields, serializers
from rest_framework.serializers import ModelSerializer
from rest_framework_gis.fields import GeometryField

from config.settings import EVENT_PREFIX
from .avalanche import (
    AREA_CHANGED_MESSAGE, AREA_EVENT_TYPES, INACTIVE_MESSAGE, OVERLAP_MESSAGE, TYPE_MESSAGE, area_point,
    build_avalanche_location, end_tlids, find_route_tlids, overlapping_event,
)
from .enums import EventSeverity, EventType, Situation
from .helpers import get_linestring_from_collection, parse_direction_from_text, parse_ride_iso_datetime
from .models import Event, Note, TrafficImpact, Condition
from .open511 import DAY_LABELS, ORDERED_DAYS, build_event_description
from .permissions import get_user_service_areas
from apps.organizations.models import ServiceArea
from apps.segments.models import AvalancheArea, Segment, ChainUp
from apps.segments.serializers import SegmentSerializer, ChainUpSerializer
from apps.shared import tz_finder
from apps.shared.helpers import transform_road_abbreviations
from apps.shared.serializers import HistorySerializer, KeyMoveSerializer, UserSerializer, VersionSerializer
from apps.users.helpers import get_social_username

log = logging.getLogger('debug')

PLANNED_EVENT = 'Planned event'
AVALANCHE_FIELDS = ['avalanche_area', 'avalanche_start', 'avalanche_end']
LINK_MAX_LENGTH = 200  # of the database column
MINUTES_PER_DAY = 1440
MINUTES_PER_WEEK = MINUTES_PER_DAY * 7


def same_coords(saved, location):
    ''' Whether an event's saved start or end is at a location, as saving rounds coords to 5 places '''

    saved_coords = (saved or {}).get('coords')
    coords = (location or {}).get('coords')
    if not saved_coords or not coords or len(saved_coords) != len(coords):
        return False
    try:
        return all(round(a, 5) == round(b, 5) for a, b in zip(saved_coords, coords))
    except TypeError:
        return False


def time_minutes(time):
    '''
    Minutes after midnight for an 'HH:MM' time, or None if it can't be read.
    Only 'HH:MM', as open511.py parses schedule times with '%H:%M'.
    '''
    match = re.fullmatch(r'(\d{1,2}):(\d{2})', time) if isinstance(time, str) else None
    if not match:
        return None

    hours, minutes = int(match[1]), int(match[2])
    if hours > 23 or minutes > 59:
        return None
    return hours * 60 + minutes


def schedule_spans(schedule):
    '''
    Minutes of the week (0 to 10080) a schedule covers, as (start, end, day
    index): overnight hours spill into the next day, and Sunday's spill wraps to
    Monday.  Matches scheduleSpans in the front end's events/forms/schedules.js.
    '''
    spans = []

    for i, day in enumerate(ORDERED_DAYS):
        if not schedule.get(day):
            continue

        start, end = 0, MINUTES_PER_DAY
        if not schedule.get('allDay'):
            start = time_minutes(schedule.get('startTime'))
            end = time_minutes(schedule.get('endTime'))
            if start is None or end is None:
                continue
            if end <= start:
                end += MINUTES_PER_DAY

        start += i * MINUTES_PER_DAY
        end += i * MINUTES_PER_DAY
        if end > MINUTES_PER_WEEK:
            spans.extend([(start, MINUTES_PER_WEEK, i), (0, end - MINUTES_PER_WEEK, i)])
        else:
            spans.append((start, end, i))

    return spans


def schedule_message(schedule):
    ''' What is wrong with a schedule on its own; '' when it is fine '''
    if not any(schedule.get(day) for day in ORDERED_DAYS):
        return 'Select at least one day'
    if schedule.get('allDay'):
        return ''

    start_time = schedule.get('startTime')
    end_time = schedule.get('endTime')
    if not start_time or not end_time:
        return 'Set when it begins and ends'
    if time_minutes(start_time) is None or time_minutes(end_time) is None:
        return 'Enter times as HH:MM'
    if time_minutes(start_time) == time_minutes(end_time):
        return 'Begins and ends can’t be the same time'
    return ''


def schedule_overlaps(spans, index):
    '''
    The day indexes on which the schedule at index overlaps others, and the
    indexes of those others, from each schedule's spans
    '''
    days = set()
    others = set()
    for start, end, day in spans[index]:
        for j, other_spans in enumerate(spans):
            if j != index and any(start < other_end and other_start < end
                                  for other_start, other_end, _ in other_spans):
                days.add(day)
                others.add(j)
    return days, others


def schedule_problems(schedules):
    '''
    What is wrong with each schedule, by index; '' when it is fine.  The same
    rules and messages as scheduleProblems in events/forms/schedules.js.
    '''
    schedules = [schedule if isinstance(schedule, dict) else {} for schedule in schedules]

    # Checks on each schedule alone; only schedules that pass them are checked
    # for overlaps
    messages = [schedule_message(schedule) for schedule in schedules]

    spans = [
        [] if message else schedule_spans(schedule)
        for schedule, message in zip(schedules, messages)
    ]
    problems = []

    for si, message in enumerate(messages):
        if message:
            problems.append(message)
            continue

        days, others = schedule_overlaps(spans, si)
        if days:
            other_list = ', '.join(str(j + 1) for j in sorted(others))
            day_list = ', '.join(DAY_LABELS[ORDERED_DAYS[d]] for d in sorted(days))
            problems.append(f'Overlaps schedule {other_list} on {day_list}')
        else:
            problems.append('')

    return problems


class NoteSerializer(VersionSerializer):

    class Meta:
        model = Note
        fields = '__all__'

    def to_internal_value(self, data):
        validated = super().to_internal_value(data)

        if validated.get('id') is None and self.instance is None:
            validated['id'] = self.get_id()
        return validated

    def get_id(self):
        Note.lock_ids()
        # ids are text; the highest sorts first while all have six digits
        e = Note.objects.distinct('id').order_by('-id').first()
        if e is None:
            return '100000'
        else:
            return int(e.id) + 1


class NotesListSerializer(fields.ListField):
    child = NoteSerializer()

    def _event_ids_for_prefetch(self):
        # Should only be used in EventSerializer.  self.parent is that
        # serializer; with many=True, its parent is the ListSerializer
        parent = self.parent
        if parent is None:
            return []

        # Return list of event IDs in list serializer, i.e., Events Viewset
        list_serializer = parent.parent
        if list_serializer is not None and getattr(list_serializer, 'many', False):
            iterable = list_serializer.instance
            if iterable is None:
                return []

            # a manager can't be iterated; query it instead
            if isinstance(iterable, BaseManager):
                return list(iterable.values_list('id', flat=True).distinct())

            # DBC22-8066: a queryset's rows are already loaded by the list
            # serializer, which shares it; asking it for ids again is a second
            # query, and .distinct() would undo a DISTINCT ON (as on bulk rcs)
            return list({obj.id for obj in iterable})

        # Return single ID if not serializing list
        if parent.instance is not None:
            return [parent.instance.id]

        # Empty fallback
        return []

    @cached_property
    def _notes_by_event(self):
        event_ids = self._event_ids_for_prefetch()
        if not event_ids:
            return {}

        # Note.event is the event id as text, not a foreign key
        notes = (
            Note.current.filter(event__in=event_ids)
            .select_related('user')
            .order_by('-created')
        )
        by_event = {}
        for note in notes:
            by_event.setdefault(note.event, []).append(note)

        return by_event

    def get_attribute(self, instance):
        return self._notes_by_event.get(instance.id, [])


class EventSerializer(KeyMoveSerializer):
    is_closure = fields.SerializerMethodField()
    ongoing = fields.SerializerMethodField()
    notes = NotesListSerializer(required=False)
    segment = SegmentSerializer(required=False, allow_null=True)
    chainup = ChainUpSerializer(required=False, allow_null=True)
    description = fields.SerializerMethodField()
    ivr = fields.SerializerMethodField()
    was_published = fields.SerializerMethodField()

    class Meta:
        model = Event
        # 'polygon' in to_representation; only for road conditions
        exclude = ['deleted', 'polygon']
        keys_to_move = {
            '__orig__': 'meta.source',
            'type': 'event_type',
            'location.start': 'start',
            'location.end': 'end',
            'details.direction': 'direction',
            'details.severity': 'severity',
            'details.category': 'category',
            'details.situation': 'situation',
            'delays.amount': 'delay_amount',
            'delays.unit': 'delay_unit',
            'timing.nextUpdate': 'next_update',
            'timing.startTime': 'start_time',
            'timing.endTime': 'end_time',
            'timing.ongoing': 'ongoing',
            'timing.schedules': 'schedules',
            'external.url': 'link',
            'location.avalanche.area': 'avalanche_area',
            'location.avalanche.start': 'avalanche_start',
            'location.avalanche.end': 'avalanche_end',
        }

    def validate_schedules(self, schedules):
        ''' Planned events only, as the event form checks them '''
        event_type = self.initial_data.get('event_type')
        if event_type is None and self.instance is not None:
            event_type = self.instance.event_type
        if event_type != PLANNED_EVENT or schedules is None:
            return schedules

        if not isinstance(schedules, list):
            raise serializers.ValidationError('Schedules must be a list')

        messages = [
            f'Schedule {i + 1}: {problem}'
            for i, problem in enumerate(schedule_problems(schedules)) if problem
        ]
        if messages:
            raise serializers.ValidationError(messages)
        return schedules

    def validate_notes(self, notes):
        if len(notes) > 1:
            raise serializers.ValidationError(
                'At most one note can be submitted on Event creation'
            )
        return notes

    def get_is_closure(self, obj):
        return any([impact.get('closed', False) for impact in obj.impacts])

    def get_ongoing(self, obj):
        if obj.start_time is not None and obj.end_time is None:
            return True

        return False

    @cached_property
    def _editable_areas(self):
        '''
        Resolve the requesting user's editable service areas once per request to avoid repetition
        '''
        request = self.context.get('request')
        user = getattr(request, 'user', None) if request else None

        allowed_area_geometries = (
            get_user_service_areas(user)
            .exclude(geometry=None)
            .values_list('geometry', flat=True)
        )

        return [geometry.prepared for geometry in allowed_area_geometries]

    def get_description(self, obj):
        return obj.description

    def get_ivr(self, obj):
        return obj.ivr

    def get_was_published(self, obj):
        ''' Whether this or an earlier version was approved; only pending ones need the query '''
        return obj.approved or Event.objects.filter(id=obj.id, approved=True).exists()

    def validate_link(self, link):
        if link and len(link) > LINK_MAX_LENGTH:
            raise serializers.ValidationError(f'Must be {LINK_MAX_LENGTH} characters or fewer')
        return link

    def to_internal_value(self, data):
        request = self.context.get("request")
        # each save adds a version; it records who made it
        if self.instance and request and hasattr(request, "user"):
            self.instance.user = request.user

        # DBC22-7472: before the event id lock is taken in get_id(), so other
        # events can be created while the route planner is asked
        self.apply_avalanche_location(data)

        if data.get('id') is None and self.instance is None:  # creating
            data['id'] = self.get_id()

            # Notes can only be created on Event creation; this allows an
            # initial note to be submitted with the Event.
            data['notes'] = data.get('notes', [])
            for note in data['notes']:  # Note needs event ID
                note['event'] = data['id']
        else:  # updating
            if len(data.get('notes', [])) > 0:
                raise serializers.ValidationError({
                    'Notes': 'Submitting notes with existing events is not allowed.'
                })

            # set on clearing, reset on reactivating
            if data.get('status') == 'Inactive' and self.instance and self.instance.status == 'Active':
                data['last_inactivated'] = datetime.now(tz=timezone.utc)
            elif data.get('status') == 'Active' and self.instance and self.instance.status == 'Inactive':
                data['last_inactivated'] = None

        data['approved'] = self.is_automatically_approved(data)

        coords = data.get('start', {}).get('coords')
        if coords is not None:
            try:
                point = Point(coords[0], coords[1])
                # districts have no parent; only service areas do
                sa = ServiceArea.objects.filter(parent__isnull=False,
                                                geometry__contains=point).first()
                if sa is not None:
                    data['service_area'] = sa.id
            except Exception as e:
                log.error(f'getting service area failed for coords {coords} for event {data.get('id')}')
                log.exception(e)

        return super().to_internal_value(data)

    def apply_avalanche_location(self, data, preview=False):
        '''
        DBC22-7472: an active event linked to an avalanche area takes its
        start, end, line, tlids and category from the area's points, whatever
        the client sent.  Link keys not sent are the saved event's, and an area
        of None unlinks the event.  An event that isn't active keeps its saved
        link and location, so clearing one never fails.  A preview doesn't wait
        for a lock or the route planner; otherwise the route planner is asked
        before the lock is taken, and only when the event's stretch changes.
        '''

        self._avalanche_area = None
        self.read_avalanche_link(data)

        area_id = data['avalanche_area']
        if not area_id:
            # an empty area is no area, so the event counts as unlinked everywhere
            data['avalanche_area'] = data['avalanche_start'] = data['avalanche_end'] = None
            return

        status = data.get('status') or getattr(self.instance, 'status', None) or 'Active'
        if status != 'Active':
            self.keep_saved_location(data)
            return

        event_type = data.get('event_type') or getattr(self.instance, 'event_type', None)
        if event_type not in AREA_EVENT_TYPES:
            raise serializers.ValidationError({'avalanche_area': [TYPE_MESSAGE]})

        route = None if preview else self.avalanche_route(area_id, data['avalanche_start'], data['avalanche_end'])

        if not preview:
            # one avalanche write at a time, from reading the area to saving
            # the event, so areas and overlap checks see each other
            AvalancheArea.lock_ids()
        area = AvalancheArea.current.filter(id=str(area_id)).first()
        client_start = data['start'] if 'start' in data else getattr(self.instance, 'start', None)
        built = build_avalanche_location(
            area, data['avalanche_start'], data['avalanche_end'], client_start, find_tlids=False,
        )

        if not preview:
            # the route was found for the points read before the lock
            ends = (built['start'].get('coords'), built['end'].get('coords'))
            if route is None or route[0] != ends:
                raise serializers.ValidationError({'avalanche_area': [AREA_CHANGED_MESSAGE]})
            built['tlids'] = route[1]

        data.update(built)
        data['avalanche_area'] = area.id
        data['category'] = 'Avalanche'
        self._avalanche_area = area

    def read_avalanche_link(self, data):
        '''
        DBC22-7472: sets the event's avalanche fields from location.avalanche,
        with the saved event's for keys not sent
        '''

        location = data.get('location')
        sent = location.get('avalanche') if isinstance(location, dict) else None
        sent = sent if isinstance(sent, dict) else {}
        for key, field in zip(['area', 'start', 'end'], AVALANCHE_FIELDS):
            data[field] = sent[key] if key in sent else getattr(self.instance, field, None)

    def keep_saved_location(self, data):
        '''
        DBC22-7472: an event linked to an avalanche area that isn't active
        keeps the link and location it was saved with, whatever the client
        sent, as its points aren't checked: it can't be linked or moved to
        other points, only unlinked.  A new one can't be linked.
        '''

        if self.instance is None:
            raise serializers.ValidationError({'avalanche_area': [INACTIVE_MESSAGE]})

        for field in AVALANCHE_FIELDS:
            saved = getattr(self.instance, field, None)
            if str(data[field] or '') != str(saved or ''):
                raise serializers.ValidationError({field: [INACTIVE_MESSAGE]})

        data['start'] = self.instance.start
        data['end'] = self.instance.end
        data['geometry'] = self.instance.geometry
        data['tlids'] = list(self.instance.tlids or [])

    def avalanche_route(self, area_id, start_id, end_id):
        '''
        DBC22-7472: the start and end coords of an active event between two
        points of an area, read without the avalanche lock, and the tlids
        between them, as the route planner can take seconds.  An event whose
        stretch hasn't changed keeps its saved tlids without asking.  When the
        route planner fails, only the start and end ids are kept, and it's
        asked again on the event's next save.  None when the points can't be
        found, which build_avalanche_location reports.
        '''

        area = AvalancheArea.current.filter(id=str(area_id)).first()
        start_point = area_point(area, start_id) if area is not None else None
        end_point = area_point(area, end_id) if area is not None else None
        if start_point is None or end_point is None or start_id == end_id:
            return None

        start = start_point.get('location') or {}
        end = end_point.get('location') or {}
        ends = (start.get('coords'), end.get('coords'))
        if not all(ends):
            return ends, end_tlids(start, end)

        # saved tlids of only the ends may be from a failed request, so they're asked for again
        saved = self.instance
        link = [str(value or '') for value in (area_id, start_id, end_id)]
        if (
            saved is not None and saved.tlids
            and set(saved.tlids) != set(end_tlids(start, end))
            and [str(getattr(saved, field) or '') for field in AVALANCHE_FIELDS] == link
            and same_coords(saved.start, start) and same_coords(saved.end, end)
        ):
            return ends, list(saved.tlids)

        tlids = find_route_tlids(start, end)
        if tlids is None:
            log.warning(f'Kept only the end tlids of avalanche event {getattr(saved, "id", "(new)")}')
            tlids = end_tlids(start, end)
        return ends, tlids

    def validate(self, attrs):
        attrs = super().validate(attrs)

        # DBC22-7472: events in an avalanche area can't overlap
        area = getattr(self, '_avalanche_area', None)
        if area is not None:
            event_id = self.instance.id if self.instance is not None else attrs.get('id')
            other = overlapping_event(area, attrs['avalanche_start'], attrs['avalanche_end'], exclude_id=event_id)
            if other is not None:
                raise serializers.ValidationError({'avalanche_end': [OVERLAP_MESSAGE.format(
                    start=self.point_name(area, other.avalanche_start, other.start),
                    end=self.point_name(area, other.avalanche_end, other.end),
                )]})

        return attrs

    def point_name(self, area, point_id, location):
        ''' An area point's name, or the name saved on the event if the point is gone '''

        point = area_point(area, point_id) or (location or {}).get('point') or {}
        return point.get('name') or (location or {}).get('name') or ''

    def to_representation(self, instance):
        obj = super().to_representation(instance)

        # have to remove meta here to avoid sending it, rather than as an
        # excluded field, because otherwise meta doesn't get populated on the
        # way in through key movement and to_internal_value()
        if 'meta' in obj:
            del obj['meta']

        self.remove_avalanche_fields(instance, obj)
        self.add_situation_name(obj)

        if obj.get('type') == 'ROAD_CONDITION':
            if instance.segment:
                obj['location']['start']['name'] = transform_road_abbreviations(instance.segment.name)

            # check necessary for deferral in viewset to work
            if 'polygon' not in instance.get_deferred_fields():
                obj['polygon'] = instance.polygon

        else:
            # Only serialize polygon/segment for road conditions
            if 'polygon' in obj:
                del obj['polygon']

            if 'segment' in obj:
                del obj['segment']

        # Only serialize chainup for chainups
        if obj.get('type') != 'CHAIN_UP' and 'chainup' in obj:
            del obj['chainup']

        return obj

    def add_situation_name(self, obj):
        ''' Consumers like DriveBC show the situation as worded in RIDE's preview '''

        if 'details' in obj:
            situation = obj['details'].get('situation')
            obj['details']['situation_name'] = Situation(situation).label if situation in Situation.values else ''

    def remove_avalanche_fields(self, instance, obj):
        '''
        DBC22-7472: location.avalanche only for events linked to an area, and
        never the fields themselves
        '''

        if not instance.avalanche_area and isinstance(obj.get('location'), dict):
            obj['location'].pop('avalanche', None)
        for field in AVALANCHE_FIELDS:
            obj.pop(field, None)

    def is_automatically_approved(self, data):
        '''
        Return whether or not the data allows for automatic approval.

        If the severity of the event is major, or the event impacts include a
        closure, approval is not automatic unless the person submitting it is
        an approver.

        Where the submission does not include the impacts or severity, the
        current values for the instance are used if an instance exists.

        When an event had an impact with closure, and the update removes that
        impact, approval is still required.
        '''

        impacts = data.get('impacts')
        severity = data.get('severity')
        currently_major = False
        was_closure = False

        if self.instance is not None:
            if severity is None:
                severity = self.instance.severity

            prior_impacts = self.instance.impacts
            # need to detect a change from closure to non closure due to
            # removing an impact triggering closure
            was_closure = len([el for el in (prior_impacts or []) if el.get('closed', False)]) > 0

            if impacts is None:
                impacts = prior_impacts

            currently_major = self.instance.severity == 'Major'

        is_closure = was_closure or len([el for el in (impacts or []) if el.get('closed', False)]) > 0

        if severity == 'Minor' and not is_closure and not currently_major:
            return True

        request = self.context.get('request')
        if request.user.is_approver:
            return True

        return False

    def create(self, validated_data):
        # Notes need to be saved separately since they don't have an actual
        # relation field joining them
        for note in validated_data.get('notes', []):
            Note.objects.create(**note)

        # without a relation, the presence of 'notes' breaks creating the event
        if 'notes' in validated_data:
            del validated_data['notes']

        return super().create(validated_data)

    def get_id(self):
        Event.lock_ids()
        # ids are text ('RIDE-100595'); the highest sorts first while all
        # numbers have six digits
        event = Event.objects.distinct('id').order_by('-id').first()
        if event is None:
            return f'{EVENT_PREFIX}-100000'
        else:
            return f'{EVENT_PREFIX}-{int(event.id.split('-')[-1]) + 1}'


class PublicEventSerializer(EventSerializer):
    '''
    DBC22-8073: events at events/relevant, with only the fields DriveBC reads
    (apps/event/ride.py and apps/feed/serializers.py there)
    '''

    public_fields = {
        'id', 'type', 'status', 'latest_approved', 'description', 'created', 'last_updated',
        'route_projection', 'geometry', 'additional', 'impacts', 'restrictions', 'conditions',
        'details', 'location', 'timing', 'delays', 'external', 'segment', 'chainup',
    }
    public_nested_fields = {
        'segment': {'name', 'description'},
        'chainup': {'name', 'description', 'direction'},
    }

    def get_fields(self):
        fields = super().get_fields()
        fields.pop('notes', None)  # not worth querying
        fields.pop('user', None)  # not read by DriveBC
        return fields

    def to_representation(self, instance):
        obj = super().to_representation(instance)

        public = {key: value for key, value in obj.items() if key in self.public_fields}
        for key, keep in self.public_nested_fields.items():
            if public.get(key):
                public[key] = {k: v for k, v in public[key].items() if k in keep}

        return public


class EventHistorySerializer(EventSerializer, HistorySerializer):
    was_published = None  # not worth querying

    def get_ivr(self, obj):
        # the stored one is from before the save, with the time of the version before
        return build_event_description(obj, ivr=True)


class EventDiffSerializer(EventSerializer, HistorySerializer):
    class Meta:
        model = Event
        fields=['version', 'diff']
        keys_to_move = {}


class PendingSerializer(EventSerializer):

    latest_published_version = serializers.SerializerMethodField()
    clearing = serializers.SerializerMethodField()

    @cached_property
    def _batched_queries(self):
        '''
        Fetch and cache querysets in memory to prevent repeated queries from each instance
        '''

        # When serializing a list, the loaded objects live on the parent
        # ListSerializer; for a single object they live on this serializer.
        instances = self.parent.instance if self.parent is not None else self.instance
        if instances is None:
            return {}, set()

        # make single event instance iterable for logic below
        if not hasattr(instances, '__iter__'):
            instances = [instances]

        ids = {obj.id for obj in instances}
        if not ids:
            return {}, set()

        # the published version (latest approved) of each event
        published_versions = dict(
            Event.current.filter(id__in=ids).values_list('id', 'version')
        )
        # Event.objects includes every version
        active_event_ids = set(
            Event.objects.filter(id__in=ids, status='Active').values_list('id', flat=True)
        )
        return published_versions, active_event_ids

    def get_latest_published_version(self, obj):
        published_versions = self._batched_queries[0]
        return published_versions.get(obj.id)

    def get_clearing(self, obj):
        if obj.status == 'Active':
            return False

        # is there an earlier version, approved or not, that was active?
        active_event_ids = self._batched_queries[1]
        return obj.id in active_event_ids


class TrafficImpactSerializer(ModelSerializer):

    class Meta:
        model = TrafficImpact
        fields = ['id', 'label', 'order', 'closed']


class ConditionSerializer(ModelSerializer):
    class Meta:
        model = Condition
        fields = "__all__"


class ChainUpEventSerializer(EventSerializer):
    chainup = serializers.PrimaryKeyRelatedField(queryset=ChainUp.objects.all(), required=False, allow_null=True)
    first_reported = serializers.SerializerMethodField()

    def get_first_reported(self, obj):
        first_approved_event = Event.objects.filter(approved=True, id=obj.id).order_by('version').first()
        return {
            'user': UserSerializer(first_approved_event.user).data if first_approved_event and first_approved_event.user else None,
            'date': first_approved_event.created if first_approved_event else None,
        }

    class Meta:
        model = Event
        fields = "__all__"
        keys_to_move = {
            '__orig__': 'meta.source',
            'type': 'event_type',
            'location.start': 'start',
            'location.end': 'end',
            'details.direction': 'direction',
            'details.severity': 'severity',
            'details.category': 'category',
            'details.situation': 'situation',
            'delays.amount': 'delay_amount',
            'delays.unit': 'delay_unit',
            'timing.nextUpdate': 'next_update',
            'timing.startTime': 'start_time',
            'timing.endTime': 'end_time',
            'timing.ongoing': 'ongoing',
            'timing.schedules': 'schedules',
            'external.url': 'link',
        }


class RcSerializer(EventSerializer):
    segment = serializers.PrimaryKeyRelatedField(
        queryset=Segment.objects.all(),
        required=False,
        allow_null=True,
    )

    first_reported = serializers.SerializerMethodField()

    # unused on bulk rcs page; None removes the fields EventSerializer declares
    description = None
    ivr = None
    was_published = None

    # build one cached map for the whole list for performance
    @cached_property
    def _first_approved_by_id(self):
        instances = self.parent.instance if self.parent is not None else [self.instance]
        # DISTINCT ON id, by version: the first approved version of each event
        events = Event.objects.filter(approved=True, id__in={e.id for e in instances})\
            .select_related('user').only('id', 'created', 'user')\
            .order_by('id', 'version').distinct('id')
        return {e.id: e for e in events}

    @cached_property
    def _condition_labels(self):
        return dict(Condition.objects.values_list('id', 'label'))

    def get_first_reported(self, obj):
        first_approved_event = self._first_approved_by_id[obj.id]
        return {
            'user': UserSerializer(first_approved_event.user).data,
            'date': first_approved_event.created,
        }

    def to_representation(self, instance):
        """Override to normalize conditions to {id, label} objects."""
        obj = super().to_representation(instance)
        # DBC22-7773: polygon unused on bulk rcs page; set by EventSerializer
        obj.pop('polygon', None)

        # stored as condition ids or as {id, label}; unknown ids are dropped
        conditions = obj.get('conditions') or []
        if conditions:
            id_to_label = self._condition_labels
            normalized = []
            for condition in conditions:
                if isinstance(condition, int):
                    label = id_to_label.get(condition)
                    if label is not None:
                        normalized.append({'id': condition, 'label': label})
                elif isinstance(condition, dict):
                    condition_id = condition.get('id')
                    if isinstance(condition_id, int):
                        normalized.append({
                            'id': condition_id,
                            'label': condition.get('label') or id_to_label.get(condition_id),
                        })
            obj['conditions'] = normalized

        return obj

    class Meta:
        model = Event
        # unused fields on bulk rcs page
        exclude = ['description', 'ivr', 'polygon']

        # write-only in RcSerializer
        extra_kwargs = {'geometry': {'write_only': True}}

        keys_to_move = {
            '__orig__': 'meta.source',
            'type': 'event_type',
            'location.start': 'start',
            'location.end': 'end',
            'details.direction': 'direction',
            'details.severity': 'severity',
            'details.category': 'category',
            'details.situation': 'situation',
            'delays.amount': 'delay_amount',
            'delays.unit': 'delay_unit',
            'timing.nextUpdate': 'next_update',
            'timing.startTime': 'start_time',
            'timing.endTime': 'end_time',
            'timing.ongoing': 'ongoing',
            'timing.schedules': 'schedules',
            'external.url': 'link',
        }


class SocialUserSerializer(ModelSerializer):
    ''' A user by their IDIR or BCeID username, or their RIDE one without a social account '''

    username = serializers.SerializerMethodField()

    class Meta:
        model = get_user_model()
        fields = ['id', 'first_name', 'last_name', 'username']

    def get_username(self, obj):
        return get_social_username(obj) or obj.username


class AvalancheEventSerializer(EventSerializer):
    '''
    DBC22-7472: a row of the Avalanche page, the full event with its avalanche
    area and points, its highway, who reported it first and who last updated
    it, and whether a change or a clear awaits approval
    '''

    avalanche = serializers.SerializerMethodField()
    highway = serializers.SerializerMethodField()
    first_reported = serializers.SerializerMethodField()
    last_updated_by = serializers.SerializerMethodField()
    awaiting_approval = serializers.SerializerMethodField()
    clearing_requested = serializers.SerializerMethodField()
    was_published = None  # not worth querying

    # build the lookups once for the whole list, as RcSerializer does
    @cached_property
    def _lookups(self):
        instances = self.parent.instance if self.parent is not None else [self.instance]
        ids = {event.id for event in instances}
        area_ids = {event.avalanche_area for event in instances if event.avalanche_area}

        areas = AvalancheArea.current.filter(id__in=area_ids).defer('geometry') if area_ids else []
        first_versions = Event.objects.filter(id__in=ids, version=0)\
            .select_related('user').prefetch_related('user__socialaccount_set')\
            .only('id', 'created', 'user')
        return {
            'areas': {area.id: area for area in areas},
            'first_versions': {event.id: event for event in first_versions},
        }

    def get_avalanche(self, obj):
        if not obj.avalanche_area:
            return None

        area = self._lookups['areas'].get(obj.avalanche_area)
        return {
            'area': {
                'id': obj.avalanche_area,
                'name': area.name if area else '',
                'route': area.route_id if area else None,
                'highway': self.get_highway(obj),
                'service_area': area.area_id if area else obj.service_area_id,
            },
            'start': self.point_summary(area, obj.avalanche_start, obj.start),
            'end': self.point_summary(area, obj.avalanche_end, obj.end),
        }

    def point_summary(self, area, point_id, location):
        ''' An area point, or the one saved on the event if the area or point is gone '''

        point = (area_point(area, point_id) if area else None) or (location or {}).get('point') or {}
        return {
            'id': point_id,
            'name': point.get('name') or '',
            'description': point.get('description') or '',
        }

    def get_highway(self, obj):
        area = self._lookups['areas'].get(obj.avalanche_area) if obj.avalanche_area else None
        if area is not None:
            return area.road_name

        return ((obj.start or {}).get('name') or '').replace('Hwy ', 'Highway ')

    def get_first_reported(self, obj):
        first_version = self._lookups['first_versions'].get(obj.id, obj)
        return {
            'user': SocialUserSerializer(first_version.user).data,
            'date': first_version.created,
        }

    def get_last_updated_by(self, obj):
        return SocialUserSerializer(obj.user).data

    def get_awaiting_approval(self, obj):
        return not obj.approved and obj.status == 'Active'

    def get_clearing_requested(self, obj):
        return not obj.approved and obj.status == 'Inactive'


# --- DBC22-7326: email notifications ---------------------------------------
# Ported from DBC DBC22-6954 @ dd9770a3: apps/feed/serializers.py
# RIDEEventSerializer and apps/event/ride.py RIDEChainupSerializer.  They map
# RIDE's API representation of an event (EventSerializer) to the fields
# DriveBC shows, so notification emails match DriveBC.

def get_drivebc_route_at(point):
    ''' route_at for a start or end point - was "route-designator" but now "name" '''

    route_name = point.get('name', '')
    route_alias = point.get('alias')

    # DBC22-6838: skip highway-number aliases, e.g. "Highway 3 And 95"
    if route_alias and re.match(r'(highway|hwy)\s*\d', route_alias, re.I):
        route_alias = None

    return route_name + ', ' + route_alias if route_alias else route_name


def get_point_timezone(point, default):
    ''' Time zone at a point's coordinates '''

    coords = point.get('coords')
    return (tz_finder.timezone_at(lng=coords[0], lat=coords[1]) or default) if coords else default


def add_nearby_description(fields, location_key, nearby_locs):
    ''' Add a point's nearby places to the location description and closest landmark '''

    if not nearby_locs:
        return

    location_description = fields['location_description']
    location_description += 'Starts: ' if location_key == 'start' else '<br><br>Ends: '

    for loc in nearby_locs:
        if not fields['closest_landmark'] and (loc.get('name') or loc.get('phrase')):
            fields['closest_landmark'] = loc.get('name') or loc.get('phrase')

        location_description += '<br>' + loc.get('phrase', '')

    fields['location_description'] = location_description


def get_drivebc_location_fields(locations_data):
    '''
    route_at, closest_landmark, location_description and timezone (default
    Vancouver) from an event's start and end points.  The time zone comes
    from the start; route_at from the last point.
    '''

    fields = {
        'route_at': '',
        'closest_landmark': '',
        'location_description': '',
        'timezone': 'America/Vancouver',
    }

    for location_key in ('start', 'end'):
        start_or_end = locations_data.get(location_key, {})
        if not start_or_end:
            continue

        if location_key == 'start':
            fields['timezone'] = get_point_timezone(start_or_end, fields['timezone'])

        fields['route_at'] = get_drivebc_route_at(start_or_end)
        add_nearby_description(fields, location_key, start_or_end.get('nearby', []))

    return fields


class DriveBCEventSerializer(serializers.Serializer):
    id = serializers.CharField()
    closed = serializers.BooleanField(default=False)
    highway_segment_names = serializers.CharField(allow_blank=True)
    location_description = serializers.CharField(allow_blank=True)
    closest_landmark = serializers.CharField(allow_blank=True)
    next_update = serializers.DateTimeField(allow_null=True)
    start_point_linear_reference = serializers.FloatField(allow_null=True)
    route_at = serializers.CharField(allow_blank=True)
    timezone = serializers.CharField(allow_blank=True)

    def to_internal_value(self, data):
        # closed
        data["closed"] = any(impact.get('closed') for impact in data.get("impacts", []))

        # highway_segment_names
        segment = data.get("segment", None)
        data['highway_segment_names'] = segment.get('name') if segment else ''

        if segment:  # Bulk road conditions
            data.update(get_drivebc_location_fields({}))
            data["location_description"] = segment.get('description') or ''

        else:  # All other non-chainup events
            data.update(get_drivebc_location_fields(data.get("location", {})))

        # next_update
        timing = data.get("timing", {})
        data["next_update"] = timing.get('nextUpdate')

        # start_point_linear_reference
        data["start_point_linear_reference"] = data.get('route_projection', 0)

        return super().to_internal_value(data)


class DriveBCChainupSerializer(DriveBCEventSerializer):
    """Maps RIDE CHAIN_UP API payloads into DriveBC event fields."""
    highway_segment_names = serializers.CharField(allow_blank=True)
    location_description = serializers.CharField(allow_blank=True)

    schedule = serializers.JSONField()
    description = serializers.CharField(max_length=1024)
    event_type = serializers.CharField(max_length=32)
    severity = serializers.CharField(max_length=32)
    direction = serializers.CharField(max_length=32)
    location = GeometryField()
    route_from = serializers.CharField(max_length=128)
    route_to = serializers.CharField(
        max_length=128, required=False, allow_blank=True, default=''
    )
    first_created = serializers.DateTimeField()
    last_updated = serializers.DateTimeField()

    def to_internal_value(self, data):
        payload = {}

        line = get_linestring_from_collection(data.get('geometry'))
        if line is None:
            raise serializers.ValidationError(
                {'geometry': 'Expected a LineString or GeometryCollection containing a LineString.'}
            )

        payload['id'] = data.get('id')
        payload['location'] = line
        payload['schedule'] = {"intervals": []}

        payload['event_type'] = EventType.CHAIN_UP
        payload['severity'] = EventSeverity.MINOR \
            if data.get('details', {}).get('severity') == 'Minor' else EventSeverity.MAJOR
        payload['first_created'] = parse_ride_iso_datetime(data.get('created'))
        payload['last_updated'] = parse_ride_iso_datetime(data.get('last_updated'))

        # Parsed from chainup description
        chainup = data.get('chainup') or {}
        description = chainup.get('description') or ''
        name = chainup.get('name') or ''
        highway, _, highway_description = description.partition(', ')
        payload['description'] = 'Commercial chain up in effect ' + highway_description + '.'
        payload['route_from'] = name
        payload['route_to'] = ''  # Unused on FE

        # RIDE hardcodes details.direction to empty/NONE for chain-ups; direction
        # is encoded in route_from (e.g. "Highway 20, Westbound, Heckman Pass ...").
        payload['direction'] = parse_direction_from_text(payload['route_from'])

        res = super().to_internal_value(payload)
        res['route_at'] = highway

        # Override these fields
        res["highway_segment_names"] = name
        res["location_description"] = description

        # RIDE: chain-ups have a next update too
        res['next_update'] = parse_ride_iso_datetime((data.get('timing') or {}).get('nextUpdate'))

        return res
