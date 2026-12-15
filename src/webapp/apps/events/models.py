from datetime import datetime, timedelta, timezone
import logging
import os
import sys
from time import strftime, strptime

from django.contrib.gis.db import models as gis
from django.contrib.gis.geos import GeometryCollection
from django.contrib.postgres.fields import ArrayField
from django.conf import settings
from django.db import models, transaction
from django.db.models import ForeignKey, Q
from django.db.models.signals import pre_delete
from django.dispatch import receiver
from django.utils import timezone as django_timezone

import requests

from apps.events.enums import EventType
from apps.events.helpers import get_route_projection
from apps.events.open511 import build_event_description, queue_open511_data_sync
from apps.organizations.models import ServiceArea
from apps.segments.models import Segment, ChainUp, Route
from apps.shared.models import BaseModel, LocationField, OrderedListField, VersionedModel


logger = logging.getLogger(__name__)

class EverythingManager(models.Manager):

    use_in_migrations = True


class PendingManager(models.Manager):

    use_in_migrations = True

    def get_queryset(self):
        return super().get_queryset().filter(latest=True, approved=False, deleted=False)


class LatestApprovedManager(models.Manager):

    use_in_migrations = True

    def get_queryset(self):
        return super().get_queryset().filter(latest_approved=True, deleted=False)


class RelevantManager(models.Manager):

    use_in_migrations = True

    def get_queryset(self):
        cutoff = datetime.now(timezone.utc) - timedelta(7)
        return super().get_queryset().filter(
            Q(latest_approved=True) | Q(latest=True),
            Q(status='Active') | Q(status='Inactive', last_inactivated__gte=cutoff),
            deleted=False
        )


days_of_the_week = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']
DAY_NAMES = {
  'mon': 'Monday',
  'tue': 'Tuesday',
  'wed': 'Wednesday',
  'thu': 'Thursday',
  'fri': 'Friday',
  'sat': 'Saturday',
  'sun': 'Sunday',
}
SHORT_DAY_NAMES = {
  'mon': 'Mon',
  'tue': 'Tue',
  'wed': 'Wed',
  'thu': 'Thu',
  'fri': 'Fri',
  'sat': 'Sat',
  'sun': 'Sun',
}

# annoying platform difference in underlying C library strftime implementation
TIME_FORMAT = '%-I:%M %p' if os.name != 'nt' else '%#I:%M %p'


def _is_running_tests():
    return "test" in sys.argv or os.getenv("PYTEST_CURRENT_TEST") is not None

def _is_sync_disabled():
    return _is_running_tests() or settings.DISABLE_OPEN511_SYNC

def _is_notification_disabled():
    ''' DBC22-7326: kill switch for event notification emails; off in tests '''
    return _is_running_tests() or settings.DISABLE_EVENT_NOTIFICATIONS

def parse_time(time):
    '''
    Return a time string of '17:04' as '5:04 pm'.  Return None on any input
    failing to parse.
    '''

    try:
        return strftime(TIME_FORMAT, strptime(time, '%H:%M'))
    except:
        return None

def desc(schedule, short_days=False):
    ''' Return a string describing the schedule '''

    groups = []
    current = []
    groups.append(current)

    for day in days_of_the_week:
        if schedule[day]:
            if short_days:
                current.append(SHORT_DAY_NAMES[day])
            else:
                current.append(DAY_NAMES[day])
        else:
            current = []
            groups.append(current)

    names = []
    for group in groups:
        if len(group) == 0:
            continue

        if len(group) == 7:
            names.append('every day' if schedule.get('allDay', False) else 'Every day')
        elif len(group) > 2:
            names.append(f'{group[0]} to {group[-1]}')
        else:
            names.extend(group)

    final = ', '.join(names)

    if schedule.get('allDay', False):
        final = f'All day {final}'
    else:
        start = parse_time(schedule.get('startTime'))
        end = parse_time(schedule.get('endTime'))
        if start is not None:
            if end is not None:
                final = f'{final}, from {start} to {end}'
            else:
                final = f'{final}, from {start}'
        elif end is not None:
            final = f'{final}, until {end}'

    if len(final) > 40 and not short_days:
        return desc(schedule, True)

    return final


def _round_coords(coords, decimals=5):
    if isinstance(coords, (int, float)):
        return round(coords, decimals)
    return [_round_coords(c, decimals) for c in coords]


def schedule_diff(a, b):
    a_scheds = {s['id']:desc(s) for s in a}
    b_scheds = {s['id']:desc(s) for s in b}
    diff = {}

    for s in a:
        if s['id'] not in b_scheds:
            if 'remove' not in diff:
                diff['remove'] = []
            diff['remove'].append(a_scheds[s['id']])
        elif a_scheds[s['id']] != b_scheds[s['id']]:
            if 'change' not in diff:
                diff['change'] = []
            diff['change'].append([a_scheds[s['id']], b_scheds[s['id']]])
    for s in b:
        if s['id'] not in a_scheds:
            if 'add' not in diff:
                diff['add'] = []
            diff['add'].append(b_scheds[s['id']])

    return diff


# The note on placeholder events the admin creates to advance the id sequence
# (see admin.create_dummy_inactive_event). They were never published.
ID_PLACEHOLDER_NOTE = 'Dummy placeholder for event ID sequence'


class Event(VersionedModel):
    '''
    An event is an occurrence with 1) a time, and 2) a place.

    Events are versioned: the event ID is a constant value across multiple,
    sequential versions, of which one is the latest.  As some events may need
    review and approval, the latest is not necessarily the one with the highest
    version.
    '''

    meta = models.JSONField(default=dict)
    from_bulk = models.BooleanField(default=False)
    event_type = models.CharField(blank=True, null=True)
    status = models.CharField(default='Active')
    approved = models.BooleanField(default=False)
    latest_approved = models.BooleanField(default=False)

    start = LocationField(default=dict)
    end = LocationField(default=dict, null=True)
    geometry = gis.GeometryCollectionField(blank=True, null=True)
    '''
    An ordered set of one or more points from start to end

    Optionally, may include a LineString describing the route followed by points
    '''

    tlids = ArrayField(models.IntegerField(), default=list, blank=True, null=True)
    ''' The Transport Line ID from the ITN for the segments denoted by geometry '''


    # detail
    direction = models.CharField(blank=True, null=True)
    severity = models.CharField(blank=True, null=True)
    category = models.CharField(blank=True, null=True)
    situation = models.PositiveIntegerField(default=0)

    impacts = OrderedListField(default=list)
    restrictions = OrderedListField(default=list)
    conditions = OrderedListField(default=list)
    schedules = OrderedListField(default=list, diff=schedule_diff)

    segment = ForeignKey(Segment, on_delete=models.CASCADE, blank=True, null=True)
    chainup = ForeignKey(ChainUp, on_delete=models.CASCADE, blank=True, null=True)
    service_area = ForeignKey(ServiceArea, on_delete=models.CASCADE, blank=True, null=True)

    delay_amount = models.PositiveIntegerField(default=0)
    delay_unit = models.CharField(default='minutes')

    next_update = models.DateTimeField(null=True)
    ''' Expected or due time of next update to event '''

    start_time = models.DateTimeField(null=True)
    ''' Planned, anticipated, or actual start time of event '''

    end_time = models.DateTimeField(null=True)
    ''' Planned, anticipated, or actual end time of event '''

    last_inactivated = models.DateTimeField(null=True)
    ''' The last time the event was marked inactive as of this version '''

    additional = models.TextField(blank=True, null=True)
    link = models.URLField(max_length=None, blank=True, null=True)

    # Derived presentation values, precomputed on save so the read-heavy
    # polling endpoints (/events, /pending) don't rebuild them per request.
    description = models.TextField(blank=True, default='')
    ivr = models.TextField(blank=True, default='')

    polygon = models.JSONField(null=True, blank=True)

    # for sorting along a highway
    route_projection = models.FloatField(blank=True, default=0)

    # override VersionedModel's .current manager to use latest_approved
    # rather than latest (still available via the .last manager)
    objects = EverythingManager()
    current = LatestApprovedManager()
    pending = PendingManager()
    relevant = RelevantManager()

    ignored_fields = ['meta', 'latest_approved', 'segment', 'description', 'ivr', 'polygon']

    class Meta(VersionedModel.Meta):
        indexes = [
            # The latest approved version of each event (Event.current), in
            # the order the Open511 API lists them, so its list doesn't scan
            # every version of every event
            models.Index(
                fields=['status', 'created', 'id'],
                condition=Q(latest_approved=True, deleted=False),
                name='event_current_status_idx',
            ),
            # Listing indexes here replaces VersionedModel's, so keep its
            # (id, version) index
            *VersionedModel.Meta.indexes,
        ]

    def save(self, *args, **kwargs):
        '''
        Overriding save for maintaining the `latest_approved` field.

        `latest_approved` is a convenience field to allow easy querying
        of the last approved version of a VersionedModel (thus avoiding
        an aggregation query).  Basically just setting `latest_approved`
        to `False` for all the other approved instances in the history.
        '''

        # VersionedModel.save() inserts a new row (new uuid) for each version,
        # and returns early without saving when nothing changed
        previous_uuid = self.uuid
        previous_last_updated = self.last_updated

        with transaction.atomic():
            # an overlapping save's new version is invisible to the update
            # below, which would leave both versions latest_approved
            self.lock_versions()

            self.latest_approved = self.approved
            if self.approved:
                type(self).objects\
                    .filter(id=self.id, latest_approved=True)\
                    .update(latest_approved=False)

            # Update non-rc/chain-ups segments reference
            if self.event_type not in [EventType.ROAD_CONDITION, EventType.CHAIN_UP] and self.geometry:
                event_start = self.start if self.start else {}
                event_start_location = event_start.get('name', '').replace('Hwy ', 'Highway ')

                # Filter event_route by start location name first to avoid overlapping segments
                event_route = Route.objects.filter(name=event_start_location).first()
                if event_route:
                    event_srid = self.geometry.srid or 4326
                    buffered_geometry = self.geometry.transform(3005, clone=True).buffer(150)
                    buffered_geometry.transform(event_srid)
                    segment = Segment.objects.filter(geometry__intersects=buffered_geometry, route=event_route).first()
                    self.segment = segment

            # Bulk RCs always derive geometry from the segment. Event-form saves
            # can otherwise replace the LineString with a start Point (bulk ends
            # have coords but no name), which clears the map polygon.
            if (
                self.event_type == EventType.ROAD_CONDITION
                and self.from_bulk
                and self.segment_id
                and self.segment
                and self.segment.geometry
            ):
                self.geometry = GeometryCollection(self.segment.geometry.clone())
                if self.segment.primary_point:
                    start = dict(self.start or {})
                    start['coords'] = list(self.segment.primary_point.coords)
                    self.start = start
                if self.segment.secondary_point:
                    end = dict(self.end or {})
                    end['coords'] = list(self.segment.secondary_point.coords)
                    self.end = end

            self._simplify_coords()

            # Update route projection for sorting
            self.route_projection = get_route_projection(self)

            # Precompute derived values. The IVR text ends with this save's
            # time, which auto_now only sets inside super().save(): without
            # this, an edit's text showed the previous edit's time
            self.last_updated = django_timezone.now()
            self.description = build_event_description(self)
            self.ivr = build_event_description(self, ivr=True)
            self.polygon = self._build_polygon()

            super().save(*args, **kwargs)

            inserted = self.uuid != previous_uuid  # force_update keeps the uuid
            if inserted or kwargs.get('force_update'):
                # auto_now set last_updated again, a moment later: rebuild in
                # the rare case that moved the minute the text shows
                ivr = build_event_description(self, ivr=True)
                if ivr != self.ivr:
                    self.ivr = ivr
                    Event.objects.filter(pk=self.pk).update(ivr=ivr)

            else:
                # Nothing changed, so nothing was saved: the instance keeps
                # the time it had, and the text that goes with it
                self.last_updated = previous_last_updated
                self.ivr = build_event_description(self, ivr=True)

            # DBC22-7326: queue notification emails for each new version.  Same
            # transaction as the save, so a rolled back save never notifies.
            if inserted and not self.deleted and not _is_notification_disabled():
                QueuedEventNotification.objects.create(event_uuid=self.uuid)

            # Do not sync if chain-up or sync disabled or forced update
            skip_sync = (_is_sync_disabled()
                         or self.event_type == EventType.CHAIN_UP
                         or kwargs.get('force_update'))

            if not skip_sync:
                queue_open511_data_sync(self)

    def _simplify_coords(self):
        # lines ~10m, all coords to 5 places (~1m)
        for field in ('start', 'end'):
            location = getattr(self, field)
            if location and location.get('coords'):
                setattr(self, field, {**location, 'coords': _round_coords(location['coords'])})

        if not self.geometry:
            return

        geometries = []
        for geometry in self.geometry:
            if geometry.geom_type == 'LineString' and geometry.num_points > 2:
                geometry = geometry.simplify(.0001)

            if geometry.geom_type in ('Point', 'LineString'):
                geometry = type(geometry)(_round_coords(geometry.coords), srid=geometry.srid)

            geometries.append(geometry)

        self.geometry = GeometryCollection(*geometries, srid=self.geometry.srid)

    def _build_polygon(self):
        # Build and store buffered polygon around road conditions to avoid recomputing
        if self.event_type == EventType.ROAD_CONDITION and self.geometry:
            # simplify (~50m) and round to 4 places for performance
            polygon = self.geometry.buffer_with_style(.01, end_cap_style=2, join_style=2)
            ring = polygon.simplify(.0005, preserve_topology=True).coords[0]
            return [_round_coords(point, 4) for point in ring]

        return None

    def get_ignored_fields(self):
        ignored = super().get_ignored_fields().copy()
        ignored.extend(self.ignored_fields)
        return ignored

    def unchanged_since(self, instance):
        '''
        The IVR text ends with the time of the save, so the text alone differs
        from the last version's once the minute has moved on.  That is not a
        change: the text is compared as it reads at the last version's time,
        so saving an event with nothing changed adds no version.
        '''

        if instance is None:
            return False

        # Everything but the IVR text first, so an edit needs no rebuild
        ivr = self.ivr
        self.ivr = instance.ivr
        try:
            if not super().unchanged_since(instance):
                return False
        finally:
            self.ivr = ivr

        last_updated = self.last_updated
        self.last_updated = instance.last_updated
        try:
            return build_event_description(self, ivr=True) == instance.ivr
        finally:
            self.last_updated = last_updated

    def __str__(self):
        return f'{self.id} v{self.version}'

    def get_creator_id(self):
        ''' The user who created the event, i.e., saved its first version '''

        return Event.objects.filter(id=self.id, version=0).values_list('user_id', flat=True).first()

    def _update_tlids(self):
        # if the model has no TLIDs, populate the tlids field with the start
        # TLID, and if there's an end location, the end TLID and the route TLIDs
        tlids = set()
        tlids.add(self.start['DIGITAL_ROAD_ATLAS_LINE_ID'])

        if self.end is not None:
            tlids.add(self.end['DIGITAL_ROAD_ATLAS_LINE_ID'])
            points = self.start['coords'] + self.end['coords']

            payload = {
                'points': ','.join(str(point) for point in points),
                'criteria': 'fastest',
                'distanceUnit': 'km',
                'gdf': 'resource:2.0,',
                'enable': 'tl',
            }
            try:
                response = requests.get(
                    settings.ROUTE_PLANNER_API_URL + 'route.json',
                    params=payload,
                    headers={'apiKey': settings.ROUTE_PLANNER_API_KEY })
                if response.ok:
                    tlids |= set(response.json()['tlids'])
                else:
                    response.raise_for_status()
            except Exception as e:
                logger.error(f'Failed to get route for {self}')
                logger.error(e)

        self.tlids = list(tlids)
        self.save(force_update=True)


class Open511SyncQueue(models.Model):
    '''
    Events queued for syncing to Open511 with huey task.
    '''

    event_key = models.CharField(max_length=20, unique=True)
    event = ForeignKey(Event, on_delete=models.CASCADE, related_name='+')
    previous = ForeignKey(Event, on_delete=models.SET_NULL, null=True, blank=True, related_name='+')
    created = models.DateTimeField(auto_now_add=True)
    attempts = models.PositiveIntegerField(default=0)


class QueuedEventNotification(BaseModel):
    '''
    DBC22-7326: an event version waiting for notification emails.

    Mirrors DBC's QueuedEventNotification, drained by a periodic task, but
    holds one row per event version and is never batched: each row becomes
    individual emails to each matching subscriber.
    '''

    event_uuid = models.UUIDField(unique=True)


class EventReminderNotification(BaseModel):
    '''
    DBC22-7326: due-soon and overdue reminders sent for an event.

    One row per event ID, kind and next update time, so a new next update
    starts a new series.  Rows are created before sending to avoid duplicates.
    '''

    event_id = models.CharField(max_length=20)
    kind = models.CharField(max_length=20)
    next_update = models.DateTimeField()
    end_time = models.DateTimeField(null=True, blank=True)  # at first send; a change stops overdue reminders
    last_sent = models.DateTimeField()
    count = models.PositiveIntegerField(default=1)
    stopped = models.BooleanField(default=False)

    class Meta:
        constraints = [
            models.UniqueConstraint(fields=['event_id', 'kind', 'next_update'], name='event_reminder_unique'),
        ]


class ExportedEvent(VersionedModel):
    '''
    An event in denormalized form for export to data warehouse

    Annoyingly, this cannot be a subclass of the Event model for two reasons:

        1. Django doesn't allow overriding fields of non-abstract models, so
           user can't be changed to a CharField, because...
        2. Django uses multi-table inheritance and doesn't allow for a
           standalone table, in order to take advantage of inherited methods

    This table is mainly for the purposes of the bulk import of Open511 data,
    but does describe the base form of an Event in the data warehouse.  Future
    work done to sync RIDE events to the data warehouse may find this useful;
    there should be no long-term storage of data here, but it could be used as
    short term parking while syncing is being handled in a queue-like fashion.

    The following fields are dropped from the event model as they are
    presentation conveniences, not essential data:

        tlids (segment IDs for consumption by router/On Route)
        polygon (the prebuilt buffered shape of a road condition)
        route_projection (for sorting along a highway)

    Syncing to Open511 is also removed.
    '''

    user = models.CharField()
    ''' A username or other identifier, overriding the base ForeignKey field'''

    last_updated = models.DateTimeField()
    ''' override to disable auto_now '''

    meta = models.JSONField(default=dict)
    from_bulk = models.BooleanField(default=False)
    event_type = models.CharField(blank=True, null=True)
    status = models.CharField(default='Active')
    approved = models.BooleanField(default=False)
    latest_approved = models.BooleanField(default=False)

    start = LocationField(default=dict)
    end = LocationField(default=dict, null=True)
    geometry = gis.GeometryCollectionField(blank=True, null=True)
    '''
    An ordered set of one or more points from start to end

    Optionally, may include a LineString describing the route followed by points
    '''

    # detail
    direction = models.CharField(blank=True, null=True)
    severity = models.CharField(blank=True, null=True)
    category = models.CharField(blank=True, null=True)
    situation = models.CharField(blank=True, null=True)

    impacts = OrderedListField(default=list)
    restrictions = OrderedListField(default=list)
    conditions = OrderedListField(default=list)
    schedules = OrderedListField(default=list, diff=schedule_diff)

    service_area = models.PositiveIntegerField(default=0)

    delay_amount = models.PositiveIntegerField(default=0)
    delay_unit = models.CharField(default='minutes')

    next_update = models.DateTimeField(null=True)
    ''' Expected or due time of next update to event '''

    start_time = models.DateTimeField(null=True)
    ''' Planned, anticipated, or actual start time of event '''

    end_time = models.DateTimeField(null=True)
    ''' Planned, anticipated, or actual end time of event '''

    additional = models.TextField(blank=True, null=True)
    link = models.URLField(max_length=None, blank=True, null=True)

    description = models.TextField(blank=True, default='')
    ivr = models.TextField(blank=True, default='')

    class Meta(VersionedModel.Meta):
        # every save looks up the event's history
        indexes = [models.Index(fields=['id', 'version'], name='exported_event_id_version_idx')]

    def save(self, *args, **kwargs):
        '''
        Overriding save for maintaining the `latest_approved` field.

        `latest_approved` is a convenience field to allow easy querying
        of the last approved version of a VersionedModel (thus avoiding
        an aggregation query).  Basically just setting `latest_approved`
        to `False` for all the other approved instances in the history.
        '''

        with transaction.atomic():
            self.latest_approved = self.approved
            if self.approved:
                type(self).objects\
                    .filter(id=self.id, latest_approved=True)\
                    .update(latest_approved=False)

            self._simplify_coords()
            super().save(*args, **kwargs)

    def _simplify_coords(self):
        # lines ~10m, all coords to 5 places (~1m)
        for field in ('start', 'end'):
            location = getattr(self, field)
            if location and location.get('coords'):
                setattr(self, field, {**location, 'coords': _round_coords(location['coords'])})

        if not self.geometry:
            return

        geometries = []
        for geometry in self.geometry:
            if geometry.geom_type == 'LineString' and geometry.num_points > 2:
                geometry = geometry.simplify(.0001)

            if geometry.geom_type in ('Point', 'LineString'):
                geometry = type(geometry)(_round_coords(geometry.coords), srid=geometry.srid)

            geometries.append(geometry)

        self.geometry = GeometryCollection(*geometries, srid=self.geometry.srid)

    def get_ignored_fields(self):
        ignored = super().get_ignored_fields().copy()
        ignored.extend(self.ignored_fields)
        return ignored

    def __str__(self):
        return f'{self.id} v{self.version}'


class Note(VersionedModel):
    event = models.CharField()
    text = models.TextField(blank=True)


@receiver(pre_delete, sender=Event)
def delete_related_notes(instance, **kwargs):
    for note in Note.current.filter(event=instance.id):
        note.delete()


class Choice(BaseModel):
    label = models.CharField()
    order = models.PositiveSmallIntegerField()

    class Meta:
        abstract = True


# class EventType(Choice):
#     pass


# class Category(Choice):
#     pass


class TrafficImpact(Choice):
    closed = models.BooleanField(default=False)


class Condition(Choice):
    pass


# class Restriction(Choice):
#     pass


class RouteGeometry(models.Model):
    id = models.CharField(max_length=128, primary_key=True)

    routes = gis.MultiLineStringField()

    def __str__(self):
        return self.id
