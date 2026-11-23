from unittest.mock import patch

from django.contrib.auth import get_user_model
from django.contrib.gis.geos import GeometryCollection, LineString, Point
from django.test import TestCase

from apps.events.enums import EventType
from apps.events.models import Event
from apps.organizations.models import ServiceArea
from apps.segments.models import AvalancheArea, Route

URL = '/api/avalanche-areas'
ROAD = 'Highway 1'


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
    by migrations, a superuser who manages avalanche areas and a regular user.
    '''

    def setUp(self):
        # local .env may enable toolbar; it renders even on json and needs djdt urls
        patcher = patch('config.settings.django.SHOW_DEBUG_TOOLBAR', False)
        patcher.start()
        self.addCleanup(patcher.stop)

        User = get_user_model()
        self.superuser = User.objects.create_superuser(username='admin', password='pw')
        self.user = User.objects.create_user(username='user', password='pw')

        self.service_area = ServiceArea.objects.get(id=8)  # 01 - South Island
        x, y = self.service_area.geometry.point_on_surface.coords
        self.start = (x, y)
        self.mid = (x + 0.005, y)
        self.end = (x + 0.01, y)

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

    def create_area(self, **overrides):
        self.client.force_login(self.superuser)
        response = self.client.post(URL, self.payload(**overrides), content_type='application/json')
        assert response.status_code == 201, response.content
        return response.json()

    def create_event(self, event_id, coords=None, road=ROAD, category='Avalanche',
                     status='Active', approved=True):
        start, end = coords or (self.start, self.end)
        return Event.objects.create(
            id=event_id,
            user=self.superuser,
            event_type=EventType.INCIDENT,
            category=category,
            status=status,
            approved=approved,
            start={'name': road, 'coords': list(start)},
            end={'name': road, 'coords': list(end)},
            geometry=GeometryCollection(Point(start), Point(end), LineString(start, end)),
        )

    def listed(self):
        self.client.force_login(self.superuser)
        return {area['id']: area for area in self.client.get(URL).json()}


class TestPermissions(AvalancheAreaTestCase):
    def test_anonymous_forbidden(self):
        assert self.client.get(URL).status_code == 403

    def test_user_can_read_but_not_change(self):
        area = self.create_area()
        self.client.force_login(self.user)

        assert self.client.get(URL).status_code == 200
        assert self.client.get(f'{URL}/{area["id"]}').status_code == 200
        assert self.client.post(URL, self.payload(), content_type='application/json').status_code == 403
        assert self.client.patch(
            f'{URL}/{area["id"]}', {'name': 'Renamed'}, content_type='application/json'
        ).status_code == 403
        assert self.client.delete(f'{URL}/{area["id"]}').status_code == 403


class TestCreate(AvalancheAreaTestCase):
    def test_create_derives_area_district_route_and_user(self):
        area = self.create_area()

        assert area['id'] == '100000'
        assert area['area'] == self.service_area.id
        assert area['district'] == self.service_area.parent_id
        route = Route.objects.filter(name=ROAD).first()
        assert area['route'] == (route.id if route else None)
        assert area['user']['id'] == self.superuser.id
        assert area['has_active_events'] is False
        assert area['geometry']['type'] == 'LineString'
        assert [p['id'] for p in area['points']] == ['start', 'mid1', 'end']

        # candidate reference locations are dropped; chosen ones kept
        assert 'candidates' not in area['points'][0]['location']
        assert area['points'][0]['location']['nearby'][0]['phrase'] == '1km North of Duncan'

    def test_ids_increment(self):
        first = self.create_area()
        second = self.create_area(name='Second')
        assert int(second['id']) == int(first['id']) + 1

    def assert_invalid(self, **overrides):
        self.client.force_login(self.superuser)
        response = self.client.post(URL, self.payload(**overrides), content_type='application/json')
        assert response.status_code == 400, response.content

    def test_name_required(self):
        self.assert_invalid(name='  ')

    def test_two_points_required(self):
        self.assert_invalid(points=[point('start', 'Start', self.start)])

    def test_point_ids_unique(self):
        self.assert_invalid(points=[point('a', 'Start', self.start), point('a', 'End', self.end)])

    def test_point_names_required(self):
        self.assert_invalid(points=[point('start', 'Start', self.start), point('end', '', self.end)])

    def test_points_on_same_road(self):
        self.assert_invalid(points=[
            point('start', 'Start', self.start),
            point('end', 'End', self.end, road='Highway 14'),
        ])

    def test_start_in_service_area(self):
        self.assert_invalid(points=[
            point('start', 'Start', (-140.0, 40.0)),
            point('end', 'End', (-140.1, 40.0)),
        ])

    def test_geometry_is_line(self):
        self.assert_invalid(geometry={'type': 'Point', 'coordinates': self.start})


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

    def test_delete_is_soft(self):
        assert self.client.delete(self.detail).status_code == 204
        assert self.area['id'] not in self.listed()
        assert AvalancheArea.objects.filter(id=self.area['id'], latest=True, deleted=True).exists()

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
