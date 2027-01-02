from unittest.mock import patch

from django.contrib.auth import get_user_model
from django.contrib.auth.models import Permission
from django.contrib.contenttypes.models import ContentType
from django.contrib.gis.geos import GeometryCollection, LineString, Point
from django.test import TestCase

from apps.events.enums import EventType
from apps.events.models import Event
from apps.organizations.models import ServiceArea
from apps.segments.models import AvalancheArea, Route, Segment, nearest_segment
from apps.segments.serializers import has_active_events as area_has_active_events

URL = '/api/avalanche-areas'
ROAD = 'Highway 1'
TURNS_BACK = (
    'The line turns back on itself; '
    'place the start and end points on the same side of the divided highway'
)


def location(coords, road=ROAD):
    return {
        'name': road,
        'coords': list(coords),
        'nearby': [{'id': 'municipality', 'phrase': '1km North of Duncan'}],
        'candidates': [{'id': 'candidate', 'phrase': '2km North of Duncan'}],
    }


def point(point_id, name, coords, road=ROAD, description=''):
    return {
        'id': point_id,
        'name': name,
        'description': description,
        'location': location(coords, road),
    }


class AvalancheAreaTestCase(TestCase):
    '''
    DBC22-7831: a stretch of road inside a service area from the fixture loaded
    by migrations, a superuser, an approver, a staff user and a regular user.
    '''

    def setUp(self):
        # local .env may enable toolbar; it renders even on json and needs djdt urls
        patcher = patch('config.settings.django.SHOW_DEBUG_TOOLBAR', False)
        patcher.start()
        self.addCleanup(patcher.stop)

        User = get_user_model()
        self.superuser = User.objects.create_superuser(username='admin', password='pw')
        self.user = User.objects.create_user(username='user', password='pw')
        self.staff = User.objects.create_user(username='staff', password='pw', is_staff=True)
        self.approver = User.objects.create_user(username='approver', password='pw')
        self.approver.user_permissions.add(Permission.objects.get_or_create(
            codename='approve_ride_events',
            content_type=ContentType.objects.get(app_label='users', model='rideuser'),
            defaults={'name': 'Can approve ride events'},
        )[0])

        self.service_area = ServiceArea.objects.get(id=8)  # 01 - South Island
        x, y = self.service_area.geometry.point_on_surface.coords
        self.start = (x, y)
        self.mid = (x + 0.005, y)
        self.end = (x + 0.01, y)
        self.segment = self.add_segment((x - 0.005, y), (x + 0.015, y))

    def add_segment(self, west, east, road=ROAD, segment_id='avalanche-test'):
        ''' A Ministry segment on the road, which areas must be near '''
        route = Route.objects.filter(name=road).first() or Route.objects.create(
            id=(Route.objects.order_by('-id').values_list('id', flat=True).first() or 0) + 1, name=road,
        )
        segment = Segment(
            id=segment_id, route=route, name=road, description='', sorting_order=0,
            primary_mp=0, primary_point=Point(west), secondary_mp=1, secondary_point=Point(east),
            geometry=LineString(west, east), user=self.superuser,
        )
        segment.save()
        return segment

    def payload(self, **overrides):
        data = {
            'name': 'Bear Pass',
            'points': [
                point('start', 'American Creek', self.start),
                point('mid1', 'Dahlie Creek', self.mid, description='0.5km north of Bear River'),
                point('end', 'Surprise Creek', self.end),
            ],
            'geometry': {'type': 'LineString', 'coordinates': [self.start, self.end]},
        }
        data.update(overrides)
        return data

    def beyond_end(self):
        ''' Points and line from the end point on along the road, about 370m '''
        x, y = self.end
        return {
            'points': [point('start', 'Start', self.end), point('end', 'End', (x + 0.005, y))],
            'geometry': {'type': 'LineString', 'coordinates': [self.end, (x + 0.005, y)]},
        }

    def create_area(self, **overrides):
        self.client.force_login(self.superuser)
        response = self.client.post(URL, self.payload(**overrides), content_type='application/json')
        assert response.status_code == 201, response.content
        return response.json()

    def create_event(self, event_id, coords=None, road=ROAD, category='Avalanche',
                     status='Active', approved=True, **fields):
        start, end = coords or (self.start, self.end)
        return Event.objects.create(**{
            'id': event_id,
            'user': self.superuser,
            'event_type': EventType.INCIDENT,
            'category': category,
            'status': status,
            'approved': approved,
            'start': {'name': road, 'coords': list(start)},
            'end': {'name': road, 'coords': list(end)},
            'geometry': GeometryCollection(Point(start), Point(end), LineString(start, end)),
            **fields,
        })

    def listed(self):
        self.client.force_login(self.superuser)
        return {area['id']: area for area in self.client.get(URL).json()}


class TestPermissions(AvalancheAreaTestCase):
    def test_anonymous_forbidden(self):
        assert self.client.get(URL).status_code == 403

    def test_user_forbidden(self):
        area = self.create_area()
        self.client.force_login(self.user)

        assert self.client.get(URL).status_code == 403
        assert self.client.get(f'{URL}/{area["id"]}').status_code == 403
        assert self.client.post(URL, self.payload(), content_type='application/json').status_code == 403
        assert self.client.patch(
            f'{URL}/{area["id"]}', {'name': 'Renamed'}, content_type='application/json'
        ).status_code == 403
        assert self.client.delete(f'{URL}/{area["id"]}').status_code == 403

    def test_approver_can_read_but_not_write(self):
        area = self.create_area()
        self.client.force_login(self.approver)

        assert self.client.get(URL).status_code == 200
        assert self.client.get(f'{URL}/{area["id"]}').status_code == 200
        x, y = self.start
        assert self.client.get(f'{URL}/routes', {'lng': x, 'lat': y}).status_code == 200

        assert self.client.post(URL, self.payload(), content_type='application/json').status_code == 403
        assert self.client.patch(
            f'{URL}/{area["id"]}', {'name': 'Renamed'}, content_type='application/json'
        ).status_code == 403
        assert self.client.put(f'{URL}/{area["id"]}', self.payload(), content_type='application/json').status_code == 403
        assert self.client.delete(f'{URL}/{area["id"]}').status_code == 403
        assert self.listed()[area['id']]['version'] == 0

    def test_superuser_can_create_edit_and_delete(self):
        self.client.force_login(self.superuser)

        response = self.client.post(URL, self.payload(), content_type='application/json')
        assert response.status_code == 201, response.content
        area = response.json()
        assert area['user']['id'] == self.superuser.id

        response = self.client.patch(f'{URL}/{area["id"]}', {'name': 'Renamed'}, content_type='application/json')
        assert response.status_code == 200, response.content
        assert self.client.delete(f'{URL}/{area["id"]}').status_code == 204

    def test_staff_who_is_not_approver_forbidden(self):
        area = self.create_area()
        self.client.force_login(self.staff)

        assert self.client.get(URL).status_code == 403
        assert self.client.post(URL, self.payload(), content_type='application/json').status_code == 403
        assert self.client.delete(f'{URL}/{area["id"]}').status_code == 403

    def test_superuser_is_approver(self):
        # superusers have every permission, so approve_ride_events too
        assert self.superuser.is_approver
        self.create_area()


class TestCreate(AvalancheAreaTestCase):
    def test_create_derives_area_district_route_and_user(self):
        area = self.create_area()

        assert area['id'] == '100000'
        assert area['area'] == self.service_area.id
        assert area['district'] == self.service_area.parent_id
        named = Route.objects.filter(name=ROAD).first()
        assert area['route'] == nearest_segment(Point(*self.start, srid=4326), named).route_id
        assert area['road_name'] == ROAD
        assert area['user']['id'] == self.superuser.id
        assert area['has_active_events'] is False
        assert area['geometry']['type'] == 'LineString'
        assert [p['id'] for p in area['points']] == ['start', 'mid1', 'end']

        # candidate reference locations are dropped; chosen ones kept
        assert 'candidates' not in area['points'][0]['location']
        assert area['points'][0]['location']['nearby'][0]['phrase'] == '1km North of Duncan'

    def test_ids_increment(self):
        first = self.create_area()
        second = self.create_area(name='Second', **self.beyond_end())
        assert int(second['id']) == int(first['id']) + 1

    def assert_invalid(self, **overrides):
        self.client.force_login(self.superuser)
        response = self.client.post(URL, self.payload(**overrides), content_type='application/json')
        assert response.status_code == 400, response.content
        return response

    def test_name_required(self):
        for name in ('', '  '):
            response = self.assert_invalid(name=name)
            assert response.json() == {'name': ['Enter a name for the avalanche area']}

        response = self.assert_invalid(name=None)
        assert response.json() == {'name': ['Enter a name for the avalanche area']}

    def test_two_points_required(self):
        response = self.assert_invalid(points=[point('start', 'Start', self.start)])
        assert response.json() == {'points': ['An avalanche area needs a start and an end point']}

    def test_point_ids_unique(self):
        response = self.assert_invalid(points=[point('a', 'Start', self.start), point('a', 'End', self.end)])
        assert response.json() == {'points': ['Each point needs a unique id']}

        # ids are text: a list or number is refused, not a crash
        for bad in (['a'], {'a': 1}, 5):
            response = self.assert_invalid(points=[point(bad, 'Start', self.start), point('end', 'End', self.end)])
            assert response.json() == {'points': ['Each point needs a unique id']}

    def test_point_names_required(self):
        response = self.assert_invalid(points=[point('start', 'Start', self.start), point('end', '', self.end)])
        assert response.json() == {'points': ['Enter a name for this point']}

        response = self.assert_invalid(points=[point('start', 'Start', self.start), point('end', 5, self.end)])
        assert response.json() == {'points': ['Enter a name for this point']}

    def test_point_name_length(self):
        self.create_area(points=[point('start', 'S' * 90, self.start), point('end', 'End', self.end)])

        response = self.assert_invalid(points=[point('start', 'S' * 91, self.start), point('end', 'End', self.end)])
        assert response.json() == {'points': ['Each point name must be 90 characters or fewer']}

    def test_point_description_length(self):
        end = point('end', 'End', self.end)
        del end['description']
        self.create_area(points=[point('start', 'Start', self.start, description='D' * 200), end])

        response = self.assert_invalid(
            points=[point('start', 'Start', self.start, description='D' * 201), point('end', 'End', self.end)],
        )
        assert response.json() == {'points': ['Each point description must be 200 characters or fewer']}

        response = self.assert_invalid(
            points=[point('start', 'Start', self.start, description=['D']), point('end', 'End', self.end)],
        )
        assert response.json() == {'points': ['Each point description must be text']}

    def test_points_on_same_road(self):
        # judged by Ministry highway, not by the road names
        area = self.create_area(points=[
            point('start', 'Start', self.start),
            point('mid1', 'Mid', self.mid, road='Trans-Canada Hwy'),
            point('end', 'End', self.end, road='Highway 14'),
        ])
        assert area['route'] == self.segment.route_id

    def test_points_on_highways_that_never_share_refused(self):
        x, y = self.start
        end = (x + 0.01, y + 0.004)  # about 450m north of the road
        self.add_segment((x + 0.005, y + 0.004), (x + 0.02, y + 0.004), road='Highway 14', segment_id='avalanche-14')

        response = self.assert_invalid(
            points=[point('start', 'Start', self.start), point('end', 'End', end, road='Highway 14')],
            geometry={'type': 'LineString', 'coordinates': [self.start, (x + 0.01, y), end]},
        )
        assert response.json() == {'points': ['Both start and end pin must be on the same road']}

    def test_shared_stretch_takes_the_highway_at_both_ends(self):
        # Highway 95 shares the road from the start, then turns north before the end
        x, y = self.start
        self.add_segment((x - 0.005, y), (x + 0.003, y), road='Highway 95', segment_id='avalanche-95')
        self.add_segment((x + 0.003, y), (x + 0.003, y + 0.01), road='Highway 95', segment_id='avalanche-95-north')

        area = self.create_area(points=[
            point('start', 'Start', self.start, road='Highway 95'),
            point('end', 'End', self.end),
        ])
        assert area['route'] == self.segment.route_id
        assert AvalancheArea.current.get(id=area['id']).route_id == self.segment.route_id

    def test_shared_stretch_prefers_the_start_road(self):
        x, y = self.start
        shared = self.add_segment((x - 0.005, y), (x + 0.015, y), road='Highway 95', segment_id='avalanche-95')

        for road, route_id in (('Highway 95', shared.route_id), ('Highway 1', self.segment.route_id)):
            area = self.create_area(points=[
                point('start', 'Start', self.start, road=road),
                point('end', 'End', self.end, road=road),
            ])
            assert area['route'] == route_id
            assert area['road_name'] == road
            self.client.delete(f'{URL}/{area["id"]}')

    def test_start_in_service_area(self):
        response = self.assert_invalid(
            points=[
                point('start', 'Start', (-140.0, 40.0)),
                point('end', 'End', (-140.1, 40.0)),
            ],
            geometry={'type': 'LineString', 'coordinates': [(-140.0, 40.0), (-140.1, 40.0)]},
        )
        assert response.json() == {'points': ['The start point must be in a service area']}

    def test_on_ministry_road(self):
        x, y = self.start
        # each about 600m from the other point
        for west, east in (((x + 0.008, y), (x + 0.015, y)), ((x - 0.005, y), (x + 0.002, y))):
            Segment.objects.filter(uuid=self.segment.uuid).update(geometry=LineString(west, east, srid=4326))
            response = self.assert_invalid()
            assert response.json() == {'points': ['Current location is not a valid Ministry road for avalanche areas']}

    def test_geometry_is_line(self):
        for geometry in (
            {'type': 'Point', 'coordinates': self.start},
            {'type': 'LineString', 'coordinates': []},
        ):
            response = self.assert_invalid(geometry=geometry)
            assert 'geometry' in response.json()

        response = self.assert_invalid(geometry={'type': 'Point', 'coordinates': self.start})
        assert response.json() == {'geometry': ['The avalanche area must be a line']}

    def test_coordinates_are_numbers(self):
        x, y = self.end
        self.assert_invalid(points=[point('start', 'Start', self.start), point('end', 'End', (str(x), str(y)))])

    def test_road_name_is_text(self):
        response = self.assert_invalid(points=[point('start', 'Start', self.start, road=97), point('end', 'End', self.end)])
        assert response.json() == {'points': ['Avalanche area points must be on a road']}

    def test_coordinates_are_lng_lat(self):
        response = self.assert_invalid(points=[point('start', 'Start', self.start), point('end', 'End', (500, 500))])
        assert response.json() == {'points': ['Each point needs a location']}

    def test_at_least_300m_long(self):
        x, y = self.start
        end = (x + 0.002, y)  # about 150m
        response = self.assert_invalid(
            points=[point('start', 'Start', self.start), point('end', 'End', end)],
            geometry={'type': 'LineString', 'coordinates': [self.start, end]},
        )
        assert response.json() == {'geometry': ['Place the end point at least 300m from the start point']}

    def test_300m_measured_between_points(self):
        x, y = self.start
        end = (x + 0.002, y)  # about 150m
        padded = [(x - 0.0012, y), (x + 0.0032, y)]  # about 325m, each end about 90m out
        response = self.assert_invalid(
            points=[point('start', 'Start', self.start), point('end', 'End', end)],
            geometry={'type': 'LineString', 'coordinates': padded},
        )
        assert response.json() == {'geometry': ['Place the end point at least 300m from the start point']}

    def test_line_runs_from_start_to_end(self):
        x, y = self.start
        short_of_end = {'type': 'LineString', 'coordinates': [self.start, (x + 0.006, y)]}
        past_start = {'type': 'LineString', 'coordinates': [(x + 0.003, y), self.end]}

        for geometry in (short_of_end, past_start):
            response = self.assert_invalid(geometry=geometry)
            assert 'geometry' in response.json()

    def test_line_turns_back(self):
        ''' A route between opposite carriageways, out past the end and back '''
        x, y = self.start
        beside = y + 0.0002  # about 22m, the other carriageway
        looped = [self.start, (x + 0.015, y), (x + 0.015, beside), (x + 0.01, beside)]
        response = self.assert_invalid(geometry={'type': 'LineString', 'coordinates': looped})
        assert response.json() == {'geometry': [TURNS_BACK]}

        # and back past the start, a longer way round
        before = (x - 0.03, y)  # about 2.2km
        looped = [(x, beside), (before[0], beside), before, self.end]
        response = self.assert_invalid(geometry={'type': 'LineString', 'coordinates': looped})
        assert response.json() == {'geometry': [TURNS_BACK]}

    def test_long_line_turns_back_near_its_end(self):
        ''' Past the end and back to within 100m of it, at the end of a long line '''
        x, y = self.start
        beside = y + 0.0008  # about 90m, a wide median
        looped = [self.start, (x + 0.05, y), (x + 0.05, beside), (x + 0.04, beside)]
        response = self.assert_invalid(
            points=[point('start', 'Start', self.start), point('end', 'End', (x + 0.04, beside))],
            geometry={'type': 'LineString', 'coordinates': looped},
        )
        assert response.json() == {'geometry': [TURNS_BACK]}

    def test_line_with_bends_does_not_turn_back(self):
        x, y = self.start
        bends = [self.start, (x + 0.003, y + 0.002), (x + 0.006, y - 0.002), self.end]
        self.create_area(geometry={'type': 'LineString', 'coordinates': bends})

    def test_hairpin_does_not_turn_back(self):
        ''' A switchback with legs about 2km long and 120m apart '''
        x, y = self.start
        top = y + 0.00108
        hairpin = [self.start, (x + 0.03, y), (x + 0.03, top), (x + 0.002, top)]
        self.create_area(
            points=[point('start', 'Start', self.start), point('end', 'End', (x + 0.002, top))],
            geometry={'type': 'LineString', 'coordinates': hairpin},
        )

    def assert_midpoint_invalid(self, *midpoints):
        response = self.assert_invalid(points=[
            point('start', 'Start', self.start),
            *[point(f'mid{i}', f'Mid {i}', coords) for i, coords in enumerate(midpoints, 1)],
            point('end', 'End', self.end),
        ])
        assert response.json() == {'points': [f'Midpoints must be on {ROAD} between the start and end points']}

    def test_midpoint_between_start_and_end(self):
        x, y = self.start
        self.assert_midpoint_invalid((x + 0.02, y))

    def test_midpoint_near_line(self):
        x, y = self.start
        self.assert_midpoint_invalid((x + 0.005, y + 0.002))  # about 220m off

    def test_midpoints_in_order(self):
        x, y = self.start
        self.assert_midpoint_invalid((x + 0.006, y), (x + 0.003, y))

    def test_route_from_nearest_segment(self):
        segment, start, mid, end, geometry = self.along_segment()

        area = self.create_area(
            points=[
                point('start', 'Start', start, road='Unknown Road'),
                point('mid1', 'Mid', mid, road='Unknown Road'),
                point('end', 'End', end, road='Unknown Road'),
            ],
            geometry={'type': 'LineString', 'coordinates': geometry},
        )

        assert area['route'] == segment.route_id

    def along_segment(self):
        ''' A stretch of a fixture segment that starts in a service area '''
        for segment in Segment.current.exclude(geometry=None):
            line = segment.geometry.transform(3005, clone=True)
            if line.length < 1000:
                continue

            def at(distance):
                found = line.interpolate(distance)
                found.srid = 3005
                return found.transform(4326, clone=True).coords

            start = at(200)
            areas = ServiceArea.objects.filter(parent__isnull=False, geometry__contains=Point(start, srid=4326))
            if not areas.exists():
                continue

            inner = [c for c in line.coords if 200 < line.project(Point(c, srid=3005)) < 700]
            geometry = LineString([line.interpolate(200).coords, *inner, line.interpolate(700).coords], srid=3005)
            geometry.transform(4326)
            return segment, start, at(450), at(700), list(geometry.coords)

        raise AssertionError('no fixture segment in a service area')


class TestRoutes(AvalancheAreaTestCase):
    ''' Ministry routes near a point, for matching start and end in the editor '''

    def get(self, coords):
        x, y = coords
        return self.client.get(f'{URL}/routes', {'lat': y, 'lng': x})

    def test_routes_near_point(self):
        x, y = self.start
        shared = self.add_segment((x - 0.005, y), (x + 0.015, y), road='Highway 95', segment_id='avalanche-95')
        self.client.force_login(self.approver)

        response = self.get(self.start)
        assert response.status_code == 200, response.content
        assert {route['id'] for route in response.json()} == {self.segment.route_id, shared.route_id}

    def test_nothing_near(self):
        x, y = self.start
        self.client.force_login(self.approver)

        response = self.get((x, y + 0.01))  # about 1km off the road
        assert response.status_code == 400
        assert response.json() == {'detail': 'Current location is not a valid Ministry road for avalanche areas'}

        assert self.client.get(f'{URL}/routes').status_code == 400

    def test_coordinates_are_finite_lng_lat(self):
        self.client.force_login(self.approver)
        for lat, lng in (('nan', 'nan'), ('inf', '-123'), ('49', '500')):
            response = self.client.get(f'{URL}/routes', {'lat': lat, 'lng': lng})
            assert response.status_code == 400, (lat, lng, response.content)
            assert response.json() == {'detail': 'lat and lng are required'}

    def test_approvers_only(self):
        self.client.force_login(self.user)
        assert self.get(self.start).status_code == 403


class TestOverlap(AvalancheAreaTestCase):
    def setUp(self):
        super().setUp()
        self.area = self.create_area()

    def assert_overlaps(self, response):
        assert response.status_code == 400, response.content
        assert response.json() == {'geometry': ['An avalanche area already exists at this location']}

    def post(self, **overrides):
        return self.client.post(URL, self.payload(name='Second', **overrides), content_type='application/json')

    def test_same_stretch_refused(self):
        self.assert_overlaps(self.post())

    def test_partial_overlap_refused(self):
        x, y = self.end
        later = (x + 0.005, y)
        self.assert_overlaps(self.post(
            points=[point('start', 'Start', self.mid), point('end', 'End', later)],
            geometry={'type': 'LineString', 'coordinates': [self.mid, later]},
        ))

    def test_touching_ends_allowed(self):
        self.create_area(name='Second', **self.beyond_end())

    def test_crossing_road_allowed(self):
        x, y = self.mid
        south, north = (x, y - 0.002), (x, y + 0.002)  # about 450m, crossing at the midpoint
        self.add_segment((x, y - 0.004), (x, y + 0.004), road='Highway 14', segment_id='avalanche-crossing')

        self.create_area(
            name='Second',
            points=[point('start', 'Start', south, road='Highway 14'), point('end', 'End', north, road='Highway 14')],
            geometry={'type': 'LineString', 'coordinates': [south, north]},
        )

    def test_update_in_place_allowed(self):
        response = self.client.patch(
            f'{URL}/{self.area["id"]}', self.payload(name='Renamed'), content_type='application/json',
        )
        assert response.status_code == 200, response.content

    def test_update_onto_another_refused(self):
        other = self.create_area(name='Second', **self.beyond_end())

        response = self.client.patch(f'{URL}/{other["id"]}', self.payload(), content_type='application/json')
        self.assert_overlaps(response)
        assert self.listed()[other['id']]['version'] == 0

    def test_deleted_area_does_not_block(self):
        assert self.client.delete(f'{URL}/{self.area["id"]}').status_code == 204
        self.create_area(name='Second')


class TestActiveEvents(AvalancheAreaTestCase):
    def setUp(self):
        super().setUp()
        self.area = self.create_area()

    def has_active_events(self):
        return self.listed()[self.area['id']]['has_active_events']

    def test_active_avalanche_event_on_area(self):
        self.create_event('RIDE-1')
        assert self.has_active_events() is True

    def test_pending_avalanche_event_on_area(self):
        self.create_event('RIDE-1', approved=False)
        assert self.has_active_events() is True

    def test_cleared_avalanche_event(self):
        self.create_event('RIDE-1', status='Inactive')
        assert self.has_active_events() is False

    def test_other_category(self):
        self.create_event('RIDE-1', category='Collision')
        assert self.has_active_events() is False

    def test_other_road(self):
        self.create_event('RIDE-1', road='Highway 14')
        assert self.has_active_events() is False

    def test_same_road_elsewhere(self):
        x, y = self.end
        self.create_event('RIDE-1', coords=((x + 0.1, y), (x + 0.2, y)))
        assert self.has_active_events() is False

    def test_event_on_end_road(self):
        # the end on a stretch named for another highway sharing the road
        response = self.client.patch(f'{URL}/{self.area["id"]}', self.payload(points=[
            point('start', 'Start', self.start),
            point('end', 'End', self.end, road='Highway 95'),
        ]), content_type='application/json')
        assert response.status_code == 200, response.content

        self.create_event('RIDE-1', road='Hwy 95')
        assert self.has_active_events() is True

    def link(self, area_id=None):
        return {'avalanche_area': area_id or self.area['id'], 'avalanche_start': 'start', 'avalanche_end': 'end'}

    def test_linked_event_far_away(self):
        x, y = self.end
        self.create_event('RIDE-1', coords=((x + 0.1, y), (x + 0.2, y)), road='Highway 14', **self.link())
        assert self.has_active_events() is True

    def test_linked_event_without_geometry(self):
        self.create_event('RIDE-1', geometry=None, **self.link())
        assert self.has_active_events() is True

    def test_linked_event_cleared(self):
        self.create_event('RIDE-1', status='Inactive', **self.link())
        assert self.has_active_events() is False

    def test_event_linked_to_another_area(self):
        # on this area's line, but linked events lock only their own area
        other = self.create_area(name='Second', **self.beyond_end())
        self.create_event('RIDE-1', **self.link(other['id']))
        assert self.has_active_events() is False
        assert self.listed()[other['id']]['has_active_events'] is True

    def test_unsaved_area(self):
        self.create_event('RIDE-1', geometry=None, **self.link())
        unsaved = AvalancheArea(points=self.payload()['points'], geometry=LineString(self.start, self.end, srid=4326))
        assert area_has_active_events(unsaved) is False

        self.create_event('RIDE-2')
        assert area_has_active_events(unsaved) is True


class TestUpdateAndDelete(AvalancheAreaTestCase):
    def setUp(self):
        super().setUp()
        self.area = self.create_area()
        self.detail = f'{URL}/{self.area["id"]}'

    def test_update_saves_new_version(self):
        response = self.client.patch(self.detail, {'name': 'Renamed'}, content_type='application/json')
        assert response.status_code == 200, response.content
        assert response.json()['id'] == self.area['id']
        assert response.json()['version'] == 1
        assert self.listed()[self.area['id']]['name'] == 'Renamed'

    def test_update_revalidates_line(self):
        x, y = self.start
        short = {'type': 'LineString', 'coordinates': [self.start, (x + 0.002, y)]}
        response = self.client.patch(self.detail, {'geometry': short}, content_type='application/json')
        assert response.status_code == 400, response.content

        # points checked against the saved line
        points = self.payload()['points']
        points[1]['location']['coords'] = [x + 0.02, y]
        response = self.client.patch(self.detail, {'points': points}, content_type='application/json')
        assert response.status_code == 400, response.content
        assert 'points' in response.json()

        assert self.listed()[self.area['id']]['version'] == 0

    def test_delete_is_soft(self):
        assert self.client.delete(self.detail).status_code == 204
        assert self.area['id'] not in self.listed()
        assert AvalancheArea.objects.filter(id=self.area['id'], latest=True, deleted=True).exists()

    def test_delete_takes_the_lock(self):
        with patch.object(AvalancheArea, 'lock_ids', wraps=AvalancheArea.lock_ids) as lock_ids:
            assert self.client.delete(self.detail).status_code == 204
        lock_ids.assert_called_once()

    def test_locked_while_events_active(self):
        event = self.create_event('RIDE-1')

        response = self.client.patch(self.detail, {'name': 'Renamed'}, content_type='application/json')
        assert response.status_code == 400
        assert response.json() == {'error': 'has_active_events'}

        response = self.client.delete(self.detail)
        assert response.status_code == 400
        assert response.json() == {'error': 'has_active_events'}

        Event.objects.filter(uuid=event.uuid).update(status='Inactive')
        assert self.client.patch(
            self.detail, {'name': 'Renamed'}, content_type='application/json'
        ).status_code == 200
        assert self.client.delete(self.detail).status_code == 204

    def test_delete_takes_the_lock(self):
        with patch.object(AvalancheArea, 'lock_ids', wraps=AvalancheArea.lock_ids) as lock_ids:
            assert self.client.delete(self.detail).status_code == 204
        lock_ids.assert_called_once()
