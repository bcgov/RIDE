import math
import re

from functools import cached_property

from django.contrib.gis.gdal import GDALException
from django.contrib.gis.geos import GEOSException, LineString, Point
from django.db.models import Q

from rest_framework import serializers

from apps.events.models import Event
from apps.shared.serializers import UserSerializer
from apps.organizations.models import ServiceArea
from apps.segments.models import AvalancheArea, Segment, Route, ChainUp, nearby_routes

# DBC22-7831: same buffer Event.save uses to find an event's segment
AVALANCHE_AREA_BUFFER_METRES = 150

# DBC22-7831: avalanche area rules, with the Map settings copy
MIN_LENGTH_METRES = 300
LINE_TOLERANCE_METRES = 100
POINT_NAME_MAX_LENGTH = 90
POINT_DESCRIPTION_MAX_LENGTH = 200
NAME_MESSAGE = 'Enter a name for the avalanche area'
POINT_NAME_MESSAGE = 'Enter a name for this point'
NO_ROAD_MESSAGE = 'Avalanche area points must be on a road'
SAME_ROAD_MESSAGE = 'Both start and end pin must be on the same road'
LINE_MESSAGE = 'The avalanche area must be a line'
MIN_LENGTH_MESSAGE = 'Place the end point at least 300m from the start point'
NOT_MINISTRY_MESSAGE = 'Current location is not a valid Ministry road for avalanche areas'
LINE_ENDS_MESSAGE = 'The area line must run from the start point to the end point'
OVERLAP_MESSAGE = 'An avalanche area already exists at this location'
LOOP_MESSAGE = (
    'The line turns back on itself; '
    'place the start and end points on the same side of the divided highway'
)

# DBC22-7831: within 10m is the same spot, as for chain-ups; areas overlap when
# more than 50m of another's line is that close, which ends that touch (about
# 10m) and roads that cross (about 20m) stay under
OVERLAP_TOLERANCE_METRES = 10
OVERLAP_MIN_SHARED_METRES = 50

# DBC22-7831: a line turns back when it passes this close to its start or end
# again, at least MIN_LENGTH_METRES along it from there: the router's U-turn at
# an interchange when start and end are on opposite carriageways
TURN_BACK_METRES = 100


def line_part(line, start, end):
    ''' The part of a line between two distances along it, in its own units '''

    coords = line.coords
    part = []
    walked = 0
    for a, b in zip(coords, coords[1:]):
        step = math.dist(a, b)
        if step and walked + step >= start and walked <= end:
            # the part begins on its first step, and each step adds its end
            alongs = [end] if part else [start, end]
            for along in alongs:
                t = min(max((along - walked) / step, 0), 1)
                part.append((a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t))
        walked += step
    return LineString(part or [coords[0], coords[0]], srid=line.srid)


def turns_back(line):
    ''' Whether a line in metres comes back past its own start or end '''

    length = line.length
    if length <= MIN_LENGTH_METRES:
        return False

    first, last = Point(line.coords[0], srid=line.srid), Point(line.coords[-1], srid=line.srid)
    return line_part(line, MIN_LENGTH_METRES, length).distance(first) < TURN_BACK_METRES or \
        line_part(line, 0, length - MIN_LENGTH_METRES).distance(last) < TURN_BACK_METRES


class SegmentSerializer(serializers.ModelSerializer):
    area = serializers.SerializerMethodField()

    class Meta:
        model = Segment
        # fields = "__all__"
        exclude = ["geometry"]

    @cached_property
    def _segment_to_area(self):
        # Create map with all SAs to avoid N+1 query
        # DBC22-8066: ids only; whole areas would load every boundary
        mapping = {}
        for area_id, segment_ids in ServiceArea.objects.exclude(parent=None).values_list('id', 'segments'):
            for segment_id in segment_ids:
                mapping.setdefault(int(segment_id), area_id)
        return mapping

    def get_area(self, obj):
        return self._segment_to_area.get(int(obj.id))


class ChainUpSerializer(serializers.ModelSerializer):
    first_reported = serializers.SerializerMethodField()
    user = serializers.SerializerMethodField()

    @cached_property
    def _first_versions(self):
        # Map all first versions to avoid N+1 query
        return {
            chainup.id: chainup
            for chainup in ChainUp.objects.filter(version=0).select_related('user').defer('geometry')
        }

    def get_first_reported(self, obj):
        first_version = obj if obj.version == 0 else self._first_versions[obj.id]
        return {
            'user': UserSerializer(first_version.user).data if first_version.user else None,
            'date': first_version.created,
        }

    def get_user(self, obj):
        return UserSerializer(obj.user).data

    class Meta:
        model = ChainUp
        exclude = ["geometry"]

        # required fields that are filled in by the view on create
        extra_kwargs = {
            field: {'required': False}
            for field in ['id', 'route', 'sorting_order', 'primary_mp', 'secondary_mp', 'secondary_point']
        }


def get_active_avalanche_events():
    '''
    Active avalanche events, including changes awaiting approval, with only the
    fields needed to place them on an avalanche area.  Events linked to an area
    are included even without a geometry.
    '''

    return list(
        Event.objects
            .filter(Q(category='Avalanche', geometry__isnull=False) | Q(avalanche_area__isnull=False))
            .filter(status='Active', deleted=False)
            .filter(Q(latest=True) | Q(latest_approved=True))
            .only('id', 'start', 'geometry', 'avalanche_area')
    )


def has_active_events(area, events=None):
    '''
    An avalanche area has active events when an active event is linked to it,
    or when an active avalanche event that isn't linked to an area starts on
    one of the area's roads and lies within the buffer around its line, the
    same rule Event.save uses to find an event's segment.
    '''

    if events is None:
        events = get_active_avalanche_events()

    # an unsaved area, as seed data checks, has no linked events
    if area.id and any(event.avalanche_area == area.id for event in events):
        return True

    roads = area.road_names
    if not roads or not area.geometry:
        return False

    buffered = area.geometry.transform(3005, clone=True).buffer(AVALANCHE_AREA_BUFFER_METRES)
    return any(unlinked_event_in_area(event, roads, buffered) for event in events)


def unlinked_event_in_area(event, roads, buffered):
    '''
    Whether an active avalanche event that isn't linked to an area starts on
    one of the roads and lies within the buffered line, in EPSG:3005
    '''

    # linked events lock only their own area
    if event.avalanche_area or not event.geometry:
        return False

    start = (event.start or {}).get('name', '').replace('Hwy ', 'Highway ')
    if start not in roads:
        return False

    return any(member.transform(3005, clone=True).intersects(buffered) for member in event.geometry)


class AvalancheAreaSerializer(serializers.ModelSerializer):
    '''
    DBC22-7831: avalanche areas set up in Map Setup.  The service area and
    route are derived from the start point; the stable id is assigned on create.
    '''

    district = serializers.SerializerMethodField()
    has_active_events = serializers.SerializerMethodField()
    user = serializers.SerializerMethodField()
    # DBC22-7472: the highway an avalanche event's Location card picks first
    road_name = serializers.ReadOnlyField()

    class Meta:
        model = AvalancheArea
        fields = [
            'id', 'version', 'name', 'route', 'road_name', 'area', 'district', 'points',
            'geometry', 'has_active_events', 'user', 'created', 'last_updated',
        ]
        read_only_fields = ['id', 'version', 'route', 'area', 'created', 'last_updated']
        extra_kwargs = {
            'name': {'error_messages': {'blank': NAME_MESSAGE, 'required': NAME_MESSAGE, 'null': NAME_MESSAGE}},
        }

    @cached_property
    def _active_events(self):
        # Load active avalanche events once for all areas, to avoid N+1 queries
        return get_active_avalanche_events()

    def get_district(self, obj):
        return obj.area.parent_id

    def get_has_active_events(self, obj):
        return has_active_events(obj, self._active_events)

    def get_user(self, obj):
        return UserSerializer(obj.user).data

    def to_internal_value(self, data):
        validated = super().to_internal_value(data)

        if validated.get('id') is None and self.instance is None:
            validated['id'] = self.get_id()
        return validated

    def get_id(self):
        AvalancheArea.lock_ids()
        area = AvalancheArea.objects.distinct('id').order_by('-id').first()
        if area is None:
            return '100000'
        else:
            return str(int(area.id) + 1)

    def validate_points(self, points):
        if not isinstance(points, list) or len(points) < 2:
            raise serializers.ValidationError('An avalanche area needs a start and an end point')

        ids = set()
        for point in points:
            if not isinstance(point, dict):
                raise serializers.ValidationError('Each point must be an object')

            point_id = point.get('id')
            if not isinstance(point_id, str) or not point_id or point_id in ids:
                raise serializers.ValidationError('Each point needs a unique id')
            ids.add(point_id)

            self.validate_point_text(point)
            self.validate_point_location(point)

        return points

    def validate_point_text(self, point):
        point_name = point.get('name')
        if not isinstance(point_name, str) or not point_name.strip():
            raise serializers.ValidationError(POINT_NAME_MESSAGE)
        if len(point_name) > POINT_NAME_MAX_LENGTH:
            raise serializers.ValidationError(
                f'Each point name must be {POINT_NAME_MAX_LENGTH} characters or fewer'
            )

        description = point.get('description')
        if description is not None and not isinstance(description, str):
            raise serializers.ValidationError('Each point description must be text')
        if description and len(description) > POINT_DESCRIPTION_MAX_LENGTH:
            raise serializers.ValidationError(
                f'Each point description must be {POINT_DESCRIPTION_MAX_LENGTH} characters or fewer'
            )

    def validate_point_location(self, point):
        location = point.get('location')
        if not isinstance(location, dict):
            raise serializers.ValidationError('Each point needs a location')

        coords = location.get('coords')
        if not isinstance(coords, (list, tuple)) or len(coords) != 2 or not all(
            isinstance(c, (int, float)) and not isinstance(c, bool) and math.isfinite(c) for c in coords
        ) or not (-180 <= coords[0] <= 180 and -90 <= coords[1] <= 90):
            raise serializers.ValidationError('Each point needs a location')

        name = location.get('name')
        if not isinstance(name, str) or not name or name in ('error', 'pending'):
            raise serializers.ValidationError(NO_ROAD_MESSAGE)

        # candidate reference locations are only used while editing
        location.pop('candidates', None)

    def validate_geometry(self, value):
        if value.geom_type != 'LineString' or value.empty or len(value.coords) < 2:
            raise serializers.ValidationError(LINE_MESSAGE)
        if value.srid is None:
            value.srid = 4326
        return value

    def validate(self, attrs):
        if 'points' not in attrs and 'geometry' not in attrs:
            if self.instance is None:
                raise serializers.ValidationError({'points': 'An avalanche area needs a start and an end point'})
            return attrs

        # either may be sent alone on update; the other is the saved one
        points = attrs.get('points', getattr(self.instance, 'points', None))
        geometry = attrs.get('geometry', getattr(self.instance, 'geometry', None))
        if not points:
            raise serializers.ValidationError({'points': 'An avalanche area needs a start and an end point'})
        self.validate_line(points, geometry)
        self.validate_overlap(geometry)

        if 'points' not in attrs:
            return attrs

        start = attrs['points'][0]['location']
        lng, lat = start['coords']
        point = Point(lng, lat, srid=4326)
        area = ServiceArea.objects.filter(parent__isnull=False, geometry__contains=point).first()
        if area is None:
            raise serializers.ValidationError({'points': 'The start point must be in a service area'})

        attrs['area'] = area
        # on a Ministry road, as chain-ups are, and the same highway at both
        # ends, as chain-ups take theirs from the nearest segment; where
        # highways share the road, the one the start's road is named for first
        end = Point(*attrs['points'][-1]['location']['coords'], srid=4326)
        start_routes, end_routes = nearby_routes(point), nearby_routes(end)
        if not start_routes or not end_routes:
            raise serializers.ValidationError({'points': NOT_MINISTRY_MESSAGE})

        end_ids = {route.id for route in end_routes}
        shared = [route for route in start_routes if route.id in end_ids]
        if not shared:
            raise serializers.ValidationError({'points': SAME_ROAD_MESSAGE})

        named = start['name'].replace('Hwy ', 'Highway ')
        attrs['route'] = next((route for route in shared if route.name == named), shared[0])
        return attrs

    def validate_line(self, points, geometry):
        '''
        The line runs from the start point to the end point, which are at
        least 300m apart along it, without turning back on itself, and every
        point lies on it in order.
        '''

        try:
            line = geometry.transform(3005, clone=True)
            located = [Point(*p['location']['coords'], srid=4326).transform(3005, clone=True) for p in points]
        except (GDALException, GEOSException):
            raise serializers.ValidationError({'geometry': LINE_MESSAGE})

        if Point(line.coords[0], srid=3005).distance(located[0]) > LINE_TOLERANCE_METRES or \
                Point(line.coords[-1], srid=3005).distance(located[-1]) > LINE_TOLERANCE_METRES:
            raise serializers.ValidationError({'geometry': LINE_ENDS_MESSAGE})

        # measured along the line between the start and end points
        positions = [line.project(p) for p in located]
        if positions[-1] - positions[0] < MIN_LENGTH_METRES:
            raise serializers.ValidationError({'geometry': MIN_LENGTH_MESSAGE})

        if turns_back(line):
            raise serializers.ValidationError({'geometry': LOOP_MESSAGE})

        in_order = all(a < b for a, b in zip(positions, positions[1:]))
        on_line = all(line.distance(p) <= LINE_TOLERANCE_METRES for p in located[1:-1])
        if not (in_order and on_line):
            road = points[0]['location']['name'].replace('Hwy ', 'Highway ')
            raise serializers.ValidationError({
                'points': f'Midpoints must be on {road} between the start and end points',
            })

    def validate_overlap(self, geometry):
        ''' The line doesn't share a stretch of road with another area's '''

        buffered = geometry.transform(3005, clone=True).buffer(OVERLAP_TOLERANCE_METRES)
        nearby = buffered.transform(geometry.srid, clone=True)
        others = AvalancheArea.current.filter(geometry__intersects=nearby).only('geometry')
        if self.instance is not None:
            others = others.exclude(id=self.instance.id)

        for other in others:
            shared = other.geometry.transform(3005, clone=True).intersection(buffered)
            if shared.length > OVERLAP_MIN_SHARED_METRES:
                raise serializers.ValidationError({'geometry': OVERLAP_MESSAGE})


class RouteSerializer(serializers.ModelSerializer):
    sort_key = serializers.SerializerMethodField()

    class Meta:
        model = Route
        fields = "__all__"

    def get_sort_key(self, route):

        if route.name.startswith('Highway '):
            match = re.match(r'^Highway\s+(\d+)(.*)', route.name)
            return f'0-{int(match.group(1)):03}-{match.group(2)}'
        return f'1-0-{route.name}'
