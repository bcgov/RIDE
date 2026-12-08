from django.contrib.gis.db import models

from apps.organizations.models import ServiceArea
from apps.segments.enums import Direction
from apps.shared.models import BaseModel, OrderedListField, VersionedModel
from config import settings


class Route(BaseModel):
    id = models.PositiveIntegerField(primary_key=True)
    name = models.CharField(max_length=250)

    last_updated = models.DateTimeField(auto_now=True, editable=False, null=True, blank=True)

    def __str__(self):
        return self.name


class SegmentBase(VersionedModel):
    route = models.ForeignKey(Route, on_delete=models.CASCADE)
    name = models.CharField(max_length=90)
    description = models.CharField(max_length=255)
    sorting_order = models.PositiveIntegerField()
    primary_mp = models.FloatField()
    primary_point = models.PointField()
    secondary_mp = models.FloatField()
    secondary_point = models.PointField()
    geometry = models.LineStringField(null=True, blank=True)
    user = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.PROTECT, null=True, blank=True)
    last_updated = models.DateTimeField(auto_now=True, editable=False, null=True, blank=True)

    class Meta:
        abstract = True

    def __str__(self):
        return self.name


class Segment(SegmentBase):
    pass


def nearest_segment(point, route=None):
    ''' Nearest segment within 150m, as event saving matches segments; route's own first. '''
    local = point.transform(3005, clone=True)
    buffered = local.buffer(150)
    buffered.transform(point.srid or 4326)
    segments = list(Segment.current.filter(geometry__intersects=buffered).select_related('route'))
    # overlapping highways: keep the given route when it's nearby
    segments = [s for s in segments if s.route_id == getattr(route, 'id', None)] or segments

    return min(segments, key=lambda s: s.geometry.transform(3005, clone=True).distance(local), default=None)


class ChainUp(SegmentBase):
    area = models.ForeignKey(ServiceArea, on_delete=models.CASCADE)
    direction = models.CharField(max_length=10, choices=Direction.choices, null=True, blank=True)


class AvalancheArea(VersionedModel):
    '''
    DBC22-7831: a stretch of road that often gets avalanche deposits, set up
    by superusers in Map Setup.

    `points` holds the start point, any midpoints in road order, and the end
    point.  Each is `{ id, name, description, location }`, where `location`
    has the same shape as an event's start or end, so a later avalanche event
    can be built from any two points.
    '''

    name = models.CharField(max_length=90)
    route = models.ForeignKey(Route, on_delete=models.SET_NULL, null=True, blank=True)
    area = models.ForeignKey(ServiceArea, on_delete=models.CASCADE)
    points = OrderedListField(default=list)
    geometry = models.LineStringField()

    class Meta(VersionedModel.Meta):
        # VersionedModel's (id, version) index, named here as the name it would
        # get is over Django's limit of 30 characters
        indexes = [models.Index(fields=['id', 'version'], name='segments_avalanche_id_version')]

    def __str__(self):
        return self.name

    @property
    def road_name(self):
        ''' The road all points are on, as an event's start name ("Highway 97") '''

        location = (self.points[0].get('location') or {}) if self.points else {}
        return (location.get('name') or '').replace('Hwy ', 'Highway ')

