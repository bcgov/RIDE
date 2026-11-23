import re

from functools import cached_property

from django.contrib.gis.geos import Point
from django.db.models import Q

from rest_framework import serializers

from apps.events.models import Event
from apps.shared.serializers import UserSerializer
from apps.organizations.models import ServiceArea
from apps.segments.models import AvalancheArea, Segment, Route, ChainUp

# DBC22-7831: same buffer Event.save uses to find an event's segment
AVALANCHE_AREA_BUFFER_METRES = 150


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
    fields needed to place them on an avalanche area
    '''

    return list(
        Event.objects
            .filter(category='Avalanche', status='Active', deleted=False)
            .filter(Q(latest=True) | Q(latest_approved=True))
            .exclude(geometry=None)
            .only('id', 'start', 'geometry')
    )


def has_active_events(area, events=None):
    '''
    An avalanche area has active events when an active avalanche event starts
    on the area's road and lies within the buffer around its line, the same
    rule Event.save uses to find an event's segment.
    '''

    if events is None:
        events = get_active_avalanche_events()

    road = area.road_name
    if not road or not area.geometry:
        return False

    buffered = area.geometry.transform(3005, clone=True).buffer(AVALANCHE_AREA_BUFFER_METRES)
    for event in events:
        start = (event.start or {}).get('name', '').replace('Hwy ', 'Highway ')
        if start != road:
            continue

        for member in event.geometry:
            if member.transform(3005, clone=True).intersects(buffered):
                return True

    return False


class AvalancheAreaSerializer(serializers.ModelSerializer):
    '''
    DBC22-7831: avalanche areas set up in Map Setup.  The service area and
    route are derived from the start point; the stable id is assigned on create.
    '''

    district = serializers.SerializerMethodField()
    has_active_events = serializers.SerializerMethodField()
    user = serializers.SerializerMethodField()

    class Meta:
        model = AvalancheArea
        fields = [
            'id', 'version', 'name', 'route', 'area', 'district', 'points',
            'geometry', 'has_active_events', 'user', 'created', 'last_updated',
        ]
        read_only_fields = ['id', 'version', 'route', 'area', 'created', 'last_updated']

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

    def validate_name(self, value):
        value = value.strip()
        if not value:
            raise serializers.ValidationError('An avalanche area name is required.')
        return value

    def validate_points(self, points):
        if not isinstance(points, list) or len(points) < 2:
            raise serializers.ValidationError('An avalanche area needs a start and an end point.')

        ids = set()
        road = None
        for point in points:
            if not isinstance(point, dict):
                raise serializers.ValidationError('Each point must be an object.')

            point_id = point.get('id')
            if not point_id or point_id in ids:
                raise serializers.ValidationError('Each point needs a unique id.')
            ids.add(point_id)

            if not (point.get('name') or '').strip():
                raise serializers.ValidationError('Each point needs a name.')

            location = point.get('location')
            if not isinstance(location, dict):
                raise serializers.ValidationError('Each point needs a location.')

            coords = location.get('coords')
            if not isinstance(coords, (list, tuple)) or len(coords) != 2:
                raise serializers.ValidationError('Each point needs a location.')

            name = location.get('name')
            if not name or name in ('error', 'pending'):
                raise serializers.ValidationError('Each point must be on a road.')

            if road is None:
                road = name
            elif name != road:
                raise serializers.ValidationError('All points must be on the same road.')

            # candidate reference locations are only used while editing
            location.pop('candidates', None)

        return points

    def validate_geometry(self, value):
        if value.geom_type != 'LineString':
            raise serializers.ValidationError('The avalanche area must be a line.')
        return value

    def validate(self, attrs):
        if 'points' not in attrs:
            if self.instance is None:
                raise serializers.ValidationError({'points': 'An avalanche area needs a start and an end point.'})
            return attrs

        start = attrs['points'][0]['location']
        coords = start['coords']
        area = ServiceArea.objects.filter(
            parent__isnull=False,
            geometry__contains=Point(coords[0], coords[1]),
        ).first()
        if area is None:
            raise serializers.ValidationError({'points': 'The start point must be in a service area.'})

        attrs['area'] = area
        road = start['name'].replace('Hwy ', 'Highway ')
        attrs['route'] = Route.objects.filter(name=road).first()
        return attrs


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
