from unittest.mock import Mock, patch

from django.contrib.auth import get_user_model
from django.contrib.auth.models import Permission
from django.contrib.contenttypes.models import ContentType
from django.contrib.gis.geos import GeometryCollection, LineString, Point
from django.test import TestCase

from apps.events.avalanche import (
    AREA_CHANGED_MESSAGE, INACTIVE_MESSAGE, NO_AREA_MESSAGE, NO_END_MESSAGE, NO_POINT_MESSAGE, NO_START_MESSAGE,
    SAME_POINTS_MESSAGE, TYPE_MESSAGE,
)
from apps.events.enums import EventType
from apps.events.models import Event
from apps.organizations.models import Organization, ServiceArea
from apps.segments.models import AvalancheArea

URL = '/api/events'
ROAD = 'Highway 1'
INCIDENT = 'Incident'
PLANNED = 'Planned event'
AVALANCHE_SITUATION = 84


def area_point(point_id, name, coords, description=''):
    return {
        'id': point_id,
        'name': name,
        'description': description,
        'location': {
            'name': ROAD,
            'coords': list(coords),
            'alias': 'Trans-Canada Hwy',
            'aliases': ['Trans-Canada Hwy', 'Island Hwy'],
            'nearby': [{'id': 'municipality', 'phrase': '1km North of Duncan'}],
        },
    }


def rounded(coords):
    ''' Coords as an event saves them, to 5 places '''
    return [round(c, 5) for c in coords]


def route_response(tlids):
    response = Mock(ok=True)
    response.json.return_value = {'tlids': tlids}
    return response


class AvalancheEventTestCase(TestCase):
    '''
    DBC22-7472: an avalanche area with four points in a service area from the
    fixture loaded by migrations; an approver and a user of an organization
    there, and an outsider of an organization elsewhere.
    '''

    def setUp(self):
        # local .env may enable toolbar; it renders even on json and needs djdt urls
        patcher = patch('config.settings.django.SHOW_DEBUG_TOOLBAR', False)
        patcher.start()
        self.addCleanup(patcher.stop)

        patcher = patch('apps.events.avalanche.requests.get', return_value=route_response([7, 8]))
        self.route_planner = patcher.start()
        self.addCleanup(patcher.stop)

        self.service_area = ServiceArea.objects.get(id=8)  # 01 - South Island
        self.other_service_area = ServiceArea.objects.filter(parent__isnull=False)\
            .exclude(id=self.service_area.id).exclude(geometry=None).first()

        User = get_user_model()
        self.superuser = User.objects.create_superuser(username='admin', password='pw')
        self.approver = self.add_user('approver', self.service_area, approver=True)
        self.user = self.add_user('user', self.service_area)
        self.outsider = self.add_user('outsider', self.other_service_area, approver=True)

        x, y = self.service_area.geometry.point_on_surface.coords
        self.coords = {
            'start': (x, y),
            'mid1': (x + 0.004, y),
            'mid2': (x + 0.006, y),
            'end': (x + 0.01, y),
        }
        self.area = AvalancheArea(
            id='100000',
            name='Bear Pass',
            area=self.service_area,
            user=self.superuser,
            points=[
                area_point('start', 'American Creek', self.coords['start']),
                area_point('mid1', 'Dahlie Creek', self.coords['mid1'], description='0.5km north of Bear River'),
                area_point('mid2', 'Strohn Creek', self.coords['mid2']),
                area_point('end', 'Surprise Creek', self.coords['end']),
            ],
            geometry=LineString(self.coords['start'], self.coords['end'], srid=4326),
        )
        self.area.save()

    def add_user(self, username, service_area, approver=False):
        user = get_user_model().objects.create_user(username=username, password='pw')
        organization = Organization.objects.create(name=f'{username} organization')
        organization.service_areas.add(service_area)
        user.organizations.add(organization)
        if approver:
            user.user_permissions.add(Permission.objects.get_or_create(
                codename='approve_ride_events',
                content_type=ContentType.objects.get(app_label='users', model='rideuser'),
                defaults={'name': 'Can approve ride events'},
            )[0])
        return user

    def payload(self, start='start', end='end', area='100000', event_type=INCIDENT, severity='Minor', **overrides):
        # client coords elsewhere, which the server ignores for area events
        elsewhere = list(self.other_service_area.geometry.point_on_surface.coords)
        data = {
            'type': event_type,
            'location': {
                'start': {'name': 'Highway 99', 'coords': elsewhere, 'alias': 'Island Hwy', 'useAlias': True},
                'end': {'name': 'Highway 99', 'coords': elsewhere},
                'avalanche': {'area': area, 'start': start, 'end': end},
            },
            'details': {
                'direction': 'Both',
                'severity': severity,
                'category': 'Hazard',
                'situation': AVALANCHE_SITUATION,
            },
            'delays': {'amount': 0, 'unit': 'minutes'},
            'timing': {'nextUpdate': None, 'startTime': None, 'endTime': None, 'schedules': []},
            'external': {'url': None},
            'geometry': {'type': 'GeometryCollection', 'geometries': [{'type': 'Point', 'coordinates': elsewhere}]},
            'tlids': [99],
            'impacts': [],
            'restrictions': [],
        }
        data.update(overrides)
        return data

    def post(self, user=None, **kwargs):
        self.client.force_login(user or self.approver)
        return self.client.post(URL, self.payload(**kwargs), content_type='application/json')

    def create(self, user=None, **kwargs):
        response = self.post(user, **kwargs)
        assert response.status_code == 201, response.content
        return response.json()

    def patch(self, event_id, data, user=None):
        self.client.force_login(user or self.approver)
        return self.client.patch(f'{URL}/{event_id}', data, content_type='application/json')

    def latest(self, event_id):
        return Event.objects.get(id=event_id, latest=True)

    def overlap_message(self, start, end):
        return f'Overlaps an active event ({start} to {end}). Avalanche events can’t overlap.'


class TestCreate(AvalancheEventTestCase):
    def test_location_built_from_the_area(self):
        response = self.create(start='start', end='mid1')
        event = self.latest(response['id'])

        assert event.avalanche_area == '100000'
        assert (event.avalanche_start, event.avalanche_end) == ('start', 'mid1')
        assert event.start['coords'] == rounded(self.coords['start'])
        assert event.start['point'] == {'id': 'start', 'name': 'American Creek', 'description': '', 'area': 'Bear Pass'}
        assert event.start['alias'] == 'Island Hwy'
        assert event.end['coords'] == rounded(self.coords['mid1'])
        assert [n['phrase'] for n in event.end['nearby']] == ['Dahlie Creek (0.5km north of Bear River)']
        assert [member.geom_type for member in event.geometry] == ['Point', 'Point', 'LineString']
        assert list(event.geometry[0].coords) == rounded(self.coords['start'])
        assert sorted(event.tlids) == [7, 8]

    def test_category_forced(self):
        event = self.latest(self.create()['id'])
        assert event.category == 'Avalanche'

    def test_service_area_from_the_area(self):
        event = self.latest(self.create()['id'])
        assert event.service_area_id == self.service_area.id

    def test_planned_event(self):
        event = self.latest(self.create(event_type=PLANNED)['id'])
        assert event.avalanche_area == '100000'

    def test_approver_approved(self):
        event = self.latest(self.create(severity='Major')['id'])
        assert event.approved is True

    def test_user_major_pending(self):
        event = self.latest(self.create(user=self.user, severity='Major')['id'])
        assert event.approved is False

    def test_user_minor_approved(self):
        event = self.latest(self.create(user=self.user)['id'])
        assert event.approved is True

    def test_outside_service_area_forbidden(self):
        # the client's coords are in the outsider's area; the area's start isn't
        assert self.post(self.outsider).status_code == 403
        assert not Event.objects.exists()

    def test_update_outside_service_area_forbidden(self):
        event = self.create()
        response = self.patch(event['id'], {'details': {'severity': 'Major'}}, user=self.outsider)
        assert response.status_code == 403


class TestErrors(AvalancheEventTestCase):
    def post(self, user=None, **kwargs):
        # a superuser, as a start that can't be found fails the service area check first
        return super().post(user or self.superuser, **kwargs)

    def assert_error(self, response, field, message):
        assert response.status_code == 400, response.content
        assert response.json()[field] == [message]
        assert not Event.objects.exists()

    def test_same_points(self):
        self.assert_error(self.post(start='mid1', end='mid1'), 'avalanche_end', SAME_POINTS_MESSAGE)

    def test_missing_start(self):
        self.assert_error(self.post(start=None), 'avalanche_start', NO_START_MESSAGE)

    def test_missing_end(self):
        self.assert_error(self.post(end=''), 'avalanche_end', NO_END_MESSAGE)

    def test_point_not_in_area(self):
        self.assert_error(self.post(end='gone'), 'avalanche_end', NO_POINT_MESSAGE)

    def test_area_gone(self):
        self.assert_error(self.post(area='999999'), 'avalanche_area', NO_AREA_MESSAGE)

        self.area.delete()
        self.assert_error(self.post(), 'avalanche_area', NO_AREA_MESSAGE)

    def test_other_event_types(self):
        self.assert_error(self.post(event_type=EventType.ROAD_CONDITION), 'avalanche_area', TYPE_MESSAGE)


class TestOverlap(AvalancheEventTestCase):
    def assert_overlaps(self, response, start, end):
        assert response.status_code == 400, response.content
        assert response.json() == {'avalanche_end': [self.overlap_message(start, end)]}

    def test_same_section(self):
        self.create(start='start', end='end')
        self.assert_overlaps(self.post(start='mid1', end='mid2'), 'American Creek', 'Surprise Creek')

    def test_shared_point(self):
        self.create(start='start', end='mid1')
        self.assert_overlaps(self.post(start='end', end='mid1'), 'American Creek', 'Dahlie Creek')

    def test_separate_sections_allowed(self):
        self.create(start='start', end='mid1')
        self.create(start='mid2', end='end')

    def test_pending_version_blocks(self):
        self.create(user=self.user, severity='Major', start='start', end='mid1')
        self.assert_overlaps(self.post(start='mid1', end='end'), 'American Creek', 'Dahlie Creek')

    def test_cleared_event_does_not_block(self):
        event = self.create()
        assert self.patch(event['id'], {'status': 'Inactive'}).status_code == 200
        self.create()

    def test_never_overlaps_itself(self):
        event = self.create(start='start', end='mid1')
        response = self.patch(event['id'], {'location': {'avalanche': {'end': 'end'}}})
        assert response.status_code == 200, response.content
        assert self.latest(event['id']).end['coords'] == rounded(self.coords['end'])

    def test_update_onto_another(self):
        self.create(start='start', end='mid1')
        event = self.create(start='mid2', end='end')
        response = self.patch(event['id'], {'location': {'avalanche': {'start': 'mid1'}}})
        self.assert_overlaps(response, 'American Creek', 'Dahlie Creek')
        assert self.latest(event['id']).avalanche_start == 'mid2'

    def test_ad_hoc_event_does_not_block(self):
        start, end = self.coords['start'], self.coords['end']
        Event.objects.create(
            id='RIDE-1', user=self.superuser, event_type=INCIDENT, category='Avalanche',
            status='Active', approved=True,
            start={'name': ROAD, 'coords': list(start)}, end={'name': ROAD, 'coords': list(end)},
            geometry=GeometryCollection(Point(start), Point(end), LineString(start, end)),
        )
        self.create()

    def test_lock_taken(self):
        with patch.object(AvalancheArea, 'lock_ids', wraps=AvalancheArea.lock_ids) as lock_ids:
            self.create()
        lock_ids.assert_called()


class TestUpdate(AvalancheEventTestCase):
    def test_partial_update_keeps_the_link(self):
        event = self.create(start='start', end='mid1')
        response = self.patch(event['id'], {'details': {'severity': 'Major'}})
        assert response.status_code == 200, response.content

        saved = self.latest(event['id'])
        assert saved.severity == 'Major'
        assert (saved.avalanche_area, saved.avalanche_start, saved.avalanche_end) == ('100000', 'start', 'mid1')
        assert saved.start['alias'] == 'Island Hwy'

    def test_client_location_ignored_on_update(self):
        event = self.create()
        elsewhere = list(self.other_service_area.geometry.point_on_surface.coords)
        response = self.patch(event['id'], {'location': {'start': {'name': 'Highway 99', 'coords': elsewhere}}})
        assert response.status_code == 200, response.content
        assert self.latest(event['id']).start['coords'] == rounded(self.coords['start'])

    def test_unlink(self):
        event = self.create()
        response = self.patch(event['id'], {'location': {'avalanche': {'area': None}}})
        assert response.status_code == 200, response.content
        assert 'avalanche' not in response.json()['location']

        saved = self.latest(event['id'])
        assert (saved.avalanche_area, saved.avalanche_start, saved.avalanche_end) == (None, None, None)

    def test_unlink_with_an_empty_area(self):
        event = self.create()
        response = self.patch(event['id'], {'location': {'avalanche': {'area': ''}}})
        assert response.status_code == 200, response.content

        saved = self.latest(event['id'])
        assert (saved.avalanche_area, saved.avalanche_start, saved.avalanche_end) == (None, None, None)

    def test_clear(self):
        event = self.create()
        response = self.patch(event['id'], {'status': 'Inactive'})
        assert response.status_code == 200, response.content
        assert self.latest(event['id']).status == 'Inactive'

    def test_clear_after_the_area_is_deleted(self):
        event = self.create()
        self.area.delete()

        response = self.patch(event['id'], {'status': 'Inactive'})
        assert response.status_code == 200, response.content
        assert self.latest(event['id']).status == 'Inactive'
        assert response.json()['location']['avalanche'] == {'area': '100000', 'start': 'start', 'end': 'end'}


class TestRepresentation(AvalancheEventTestCase):
    def test_linked_event(self):
        event = self.create(start='end', end='mid1')
        assert event['location']['avalanche'] == {'area': '100000', 'start': 'end', 'end': 'mid1'}

        listed = self.client.get(f'{URL}/{event["id"]}').json()
        assert listed['location']['avalanche'] == {'area': '100000', 'start': 'end', 'end': 'mid1'}
        assert not {'avalanche_area', 'avalanche_start', 'avalanche_end'} & set(listed)

    def test_unlinked_event(self):
        payload = self.payload()
        del payload['location']['avalanche']
        self.client.force_login(self.superuser)
        response = self.client.post(URL, payload, content_type='application/json')
        assert response.status_code == 201, response.content

        event = response.json()
        assert set(event['location']) == {'start', 'end'}
        assert not {'avalanche_area', 'avalanche_start', 'avalanche_end'} & set(event)
        # the client's location, as for any event
        assert event['location']['start']['name'] == 'Highway 99'
        assert event['details']['category'] == 'Hazard'


class TestDescription(AvalancheEventTestCase):
    def test_preview_matches_the_saved_event(self):
        self.client.force_login(self.approver)
        payload = self.payload(start='start', end='mid1')
        preview = self.client.post(f'{URL}/description', payload, content_type='application/json').json()

        assert 'Highway 1, American Creek to Dahlie Creek (0.5km north of Bear River)' in preview['ivr']
        assert 'Highway 99' not in preview['ivr']
        # a preview doesn't call the route planner
        self.route_planner.assert_not_called()

        event = self.latest(self.create(start='start', end='mid1')['id'])
        assert preview == {'description': event.description, 'ivr': event.ivr}

    def test_incomplete_selection_keeps_the_sent_location(self):
        self.client.force_login(self.approver)
        payload = self.payload(end=None)
        response = self.client.post(f'{URL}/description', payload, content_type='application/json')
        assert response.status_code == 200
        assert 'Highway 99' in response.json()['ivr']

    def test_anonymous_preview_keeps_the_sent_location(self):
        payload = self.payload(start='start', end='mid1')
        response = self.client.post(f'{URL}/description', payload, content_type='application/json')
        assert response.status_code == 200
        assert 'American Creek' not in response.json()['ivr']
        assert 'Highway 99' in response.json()['ivr']


class TestInactive(AvalancheEventTestCase):
    ''' An event that isn't active keeps its saved link and location '''

    def test_new_inactive_event_cant_be_linked(self):
        # the client's start is in the outsider's area, so only the serializer stops it
        response = self.post(self.outsider, status='Inactive')
        assert response.status_code == 400, response.content
        assert response.json() == {'avalanche_area': [INACTIVE_MESSAGE]}
        assert not Event.objects.exists()

    def test_inactive_event_cant_be_moved(self):
        event = self.create(start='start', end='mid1')
        assert self.patch(event['id'], {'status': 'Inactive'}).status_code == 200

        response = self.patch(event['id'], {'location': {'avalanche': {'end': 'end'}}})
        assert response.status_code == 400, response.content
        assert response.json() == {'avalanche_end': [INACTIVE_MESSAGE]}
        assert self.latest(event['id']).avalanche_end == 'mid1'

    def test_clearing_keeps_the_saved_location(self):
        event = self.create(start='start', end='mid1')
        saved = self.latest(event['id'])

        # as the event form sends it: a placeholder geometry at the start
        start = {'name': 'Highway 99', 'coords': list(self.coords['start'])}
        placeholder = {'type': 'Point', 'coordinates': start['coords']}
        response = self.patch(event['id'], {
            'status': 'Inactive',
            'location': {'start': start, 'end': None, 'avalanche': {'area': '100000', 'start': 'start', 'end': 'mid1'}},
            'geometry': {'type': 'GeometryCollection', 'geometries': [placeholder]},
            'tlids': [99],
        })
        assert response.status_code == 200, response.content

        cleared = self.latest(event['id'])
        assert cleared.status == 'Inactive'
        assert (cleared.start, cleared.end) == (saved.start, saved.end)
        assert [member.geom_type for member in cleared.geometry] == ['Point', 'Point', 'LineString']
        assert sorted(cleared.tlids) == sorted(saved.tlids)

    def test_permission_uses_the_sent_start(self):
        # the area's start isn't used for an event that won't be active
        event = self.create()
        elsewhere = list(self.other_service_area.geometry.point_on_surface.coords)
        response = self.patch(event['id'], {
            'status': 'Inactive',
            'location': {'start': {'name': 'Highway 99', 'coords': elsewhere}},
        })
        assert response.status_code == 403


class TestTlids(AvalancheEventTestCase):
    ''' The route planner is asked before any lock, and only when the stretch changes '''

    def test_unchanged_stretch_keeps_its_tlids(self):
        event = self.create(start='start', end='mid1')
        self.route_planner.reset_mock()
        self.route_planner.side_effect = ConnectionError

        response = self.patch(event['id'], {'details': {'severity': 'Major'}})
        assert response.status_code == 200, response.content
        self.route_planner.assert_not_called()
        assert sorted(self.latest(event['id']).tlids) == [7, 8]

    def test_changed_stretch_asks_the_route_planner(self):
        event = self.create(start='start', end='mid1')
        self.route_planner.reset_mock()
        self.route_planner.return_value = route_response([9])

        response = self.patch(event['id'], {'location': {'avalanche': {'end': 'end'}}})
        assert response.status_code == 200, response.content
        self.route_planner.assert_called_once()
        assert self.latest(event['id']).tlids == [9]

    def test_route_planner_failure_keeps_the_end_ids(self):
        self.route_planner.side_effect = ConnectionError
        with self.assertLogs('apps.events.avalanche', 'ERROR'), self.assertLogs('debug', 'WARNING'):
            event = self.create()
        # the test area's points have no road atlas ids
        assert self.latest(event['id']).tlids == []

        # asked again on the next save
        self.route_planner.side_effect = None
        response = self.patch(event['id'], {'details': {'severity': 'Major'}})
        assert response.status_code == 200, response.content
        assert sorted(self.latest(event['id']).tlids) == [7, 8]

    def test_route_planner_asked_before_the_locks(self):
        calls = []
        self.route_planner.side_effect = lambda *args, **kwargs: calls.append('route') or route_response([7])
        with patch.object(AvalancheArea, 'lock_ids', side_effect=lambda: calls.append('area lock')), \
             patch.object(Event, 'lock_ids', side_effect=lambda: calls.append('event lock')):
            self.create()
        assert calls == ['route', 'area lock', 'event lock']

    def test_area_changed_while_routing(self):
        def move_end():
            points = [{**point, 'location': {**point['location'], 'coords': [0, 0]}} if point['id'] == 'end' else point
                      for point in self.area.points]
            AvalancheArea.objects.filter(id=self.area.id).update(points=points)

        with patch.object(AvalancheArea, 'lock_ids', side_effect=move_end):
            response = self.post()
        assert response.status_code == 400, response.content
        assert response.json() == {'avalanche_area': [AREA_CHANGED_MESSAGE]}
        assert not Event.objects.exists()
