import json
from unittest.mock import MagicMock, patch

import requests

from django.contrib.auth import get_user_model
from django.contrib.gis.geos import GEOSGeometry, Point
from django.db import connection
from django.db.models import QuerySet
from django.test import TestCase, override_settings
from django.test.utils import CaptureQueriesContext

from apps.events.enums import EventType
from apps.events.models import Event
from apps.events.tests.notification_utils import approver_permission
from apps.organizations.models import Organization, ServiceArea
from apps.segments.models import ChainUp, Segment
from apps.shared.tests.utils import capture


# local .env may enable toolbar; it renders even on json and needs djdt urls
@patch('config.settings.django.SHOW_DEBUG_TOOLBAR', False)
class TestChainUpUpdate(TestCase):
    def setUp(self):
        self.user = get_user_model().objects.create_superuser(username='admin', password='pw')
        self.client.force_login(self.user)
        # loaded by segments migration fixture; pinned as uuids, and so .first(), change with every database
        self.chainup = ChainUp.current.get(id='427')  # Highway 20, Heckman Pass

    def add_event(self, status):
        return Event.objects.create(
            id='RIDE-1', user=self.user, event_type=EventType.CHAIN_UP, status=status,
            approved=True, latest=True, chainup=self.chainup,
        )

    def patch(self):
        return self.client.patch(
            f'/api/chainups/{self.chainup.uuid}',
            {'name': 'Renamed', 'direction': 'NORTHBOUND'},
            content_type='application/json',
        )

    def test_update_creates_version_and_moves_events(self):
        event = self.add_event('Inactive')

        response = self.patch()

        assert response.status_code == 200, response.content
        latest = ChainUp.current.get(id=self.chainup.id)
        assert latest.uuid != self.chainup.uuid
        assert latest.name == 'Renamed'
        assert latest.direction == 'NORTHBOUND'
        event.refresh_from_db()
        assert event.chainup_id == latest.uuid

    def test_active_chainup_rejected(self):
        self.add_event('Active')

        response = self.patch()

        assert response.status_code == 400, response.content
        assert ChainUp.current.get(id=self.chainup.id).uuid == self.chainup.uuid

    def test_delete_is_soft_and_restore_undoes_it(self):
        event = self.add_event('Inactive')

        response = self.client.delete(f'/api/chainups/{self.chainup.uuid}')

        assert response.status_code == 204, response.content
        assert not ChainUp.current.filter(id=self.chainup.id).exists()
        deleted = ChainUp.objects.get(id=self.chainup.id, latest=True)
        assert deleted.deleted
        assert ChainUp.objects.filter(id=self.chainup.id).count() == 2  # history kept
        event.refresh_from_db()
        assert event.chainup_id == deleted.uuid

        # undo with the uuid the page had before deleting
        response = self.client.post(f'/api/chainups/{self.chainup.uuid}/restore')

        assert response.status_code == 200, response.content
        restored = ChainUp.current.get(id=self.chainup.id)
        assert response.json()['uuid'] == str(restored.uuid)
        assert restored.name == self.chainup.name
        event.refresh_from_db()
        assert event.chainup_id == restored.uuid

    def test_active_chainup_delete_rejected(self):
        self.add_event('Active')

        response = self.client.delete(f'/api/chainups/{self.chainup.uuid}')

        assert response.status_code == 400, response.content
        assert ChainUp.current.filter(id=self.chainup.id).exists()

    def test_restore_requires_deleted_chainup(self):
        response = self.client.post(f'/api/chainups/{self.chainup.uuid}/restore')

        assert response.status_code == 404

    def test_failed_event_repoint_rolls_back_update(self):
        event = self.add_event('Inactive')
        update = QuerySet.update

        def fail_on_events(qs, **kwargs):
            if qs.model is Event:
                raise RuntimeError('repoint failed')
            return update(qs, **kwargs)

        self.client.raise_request_exception = False
        with patch.object(QuerySet, 'update', fail_on_events):
            response = self.patch()

        assert response.status_code == 500
        assert ChainUp.current.get(id=self.chainup.id).uuid == self.chainup.uuid
        assert ChainUp.objects.filter(id=self.chainup.id).count() == 1
        event.refresh_from_db()
        assert event.chainup_id == self.chainup.uuid

    def create(self, point, **extra):
        data = {
            'name': 'New', 'description': 'Somewhere', 'direction': 'EASTBOUND',
            'area': self.chainup.area_id,
            'primary_point': {'type': 'Point', 'coordinates': point},
            **extra,
        }
        return self.client.post('/api/chainups', data, content_type='application/json')

    def road_point(self):
        ''' A segment on the chain-up's route and its middle vertex, over 100km from any other route. '''
        segment = Segment.current.get(id='149')  # Highway 20, Anahim Lake to Tatla Lake
        return segment, list(segment.geometry.coords[len(segment.geometry.coords) // 2])

    def assert_line_on(self, chainup, segment):
        line = chainup.geometry.transform(3005, clone=True)
        assert abs(line.length - 100) < 1  # same 100m as existing chain-ups
        assert chainup.secondary_point.coords == chainup.geometry.coords[-1]
        assert segment.geometry.transform(3005, clone=True).distance(line) < 1

    def test_create_fills_generated_fields(self):
        last_id = max(int(i) for i in ChainUp.objects.values_list('id', flat=True))
        segment, point = self.road_point()

        response = self.create(point)

        assert response.status_code == 201, response.content
        created = ChainUp.current.get(id=str(last_id + 1))
        assert created.name == 'New'
        assert created.user == self.user
        self.assert_line_on(created, segment)
        siblings = ChainUp.current.filter(area=created.area, route=created.route).exclude(id=created.id)
        assert created.sorting_order == max(c.sorting_order for c in siblings) + 1

    def test_create_on_existing_location_rejected(self):
        response = self.create(list(self.chainup.primary_point.coords))

        assert response.status_code == 400, response.content
        assert b'already exists' in response.content

    def test_move_follows_route_geometry(self):
        segment, point = self.road_point()

        response = self.client.patch(
            f'/api/chainups/{self.chainup.uuid}',
            {'primary_point': {'type': 'Point', 'coordinates': point}},
            content_type='application/json',
        )

        assert response.status_code == 200, response.content
        moved = ChainUp.current.get(id=self.chainup.id)
        assert moved.route_id == segment.route_id
        self.assert_line_on(moved, segment)

    def test_move_onto_another_chainup_rejected(self):
        other = ChainUp.current.exclude(id=self.chainup.id).first()

        response = self.client.patch(
            f'/api/chainups/{self.chainup.uuid}',
            {'primary_point': {'type': 'Point', 'coordinates': list(other.primary_point.coords)}},
            content_type='application/json',
        )

        assert response.status_code == 400, response.content
        assert b'already exists' in response.content

    def test_create_ignores_client_route(self):
        segment, point = self.road_point()
        other = Segment.current.exclude(route=segment.route).first()

        response = self.create(point, route=other.route_id)

        assert response.status_code == 201, response.content
        assert response.json()['route'] == segment.route_id

    def test_create_far_from_roads_rejected(self):
        response = self.create([-131.0, 51.0])  # open Pacific

        assert response.status_code == 400, response.content
        assert b'not a valid Ministry road' in response.content

    def test_route_lookup(self):
        segment, (lng, lat) = self.road_point()

        found = self.client.get('/api/chainups/route', {'lat': lat, 'lng': lng})
        missing = self.client.get('/api/chainups/route', {'lat': 51.0, 'lng': -131.0})

        assert found.status_code == 200, found.content
        assert found.json()['id'] == segment.route_id
        assert missing.status_code == 400


@patch('config.settings.django.SHOW_DEBUG_TOOLBAR', False)
class TestChainUpPermissions(TestCase):
    def test_non_superuser_approver_forbidden(self):
        user = get_user_model().objects.create_user(username='approver', password='pw')
        user.user_permissions.add(approver_permission())
        assert user.is_approver
        self.client.force_login(user)

        assert self.client.get('/api/chainups').status_code == 403
        assert self.client.get('/api/chainup-events').status_code == 403

    def test_superuser_allowed(self):
        self.client.force_login(get_user_model().objects.create_superuser(username='admin', password='pw'))

        assert self.client.get('/api/chainups').status_code == 200
        assert self.client.get('/api/chainup-events').status_code == 200


MERRITT = {'lon': -120.9015, 'lat': 50.15}  # on Hwy 8 near Merritt


@patch('config.settings.django.SHOW_DEBUG_TOOLBAR', False)
@override_settings(GBA_URL='https://gba.example/wfs', GBA_API_KEY='test-key')
class TestITNAPIView(TestCase):
    def setUp(self):
        self.user = get_user_model().objects.create_user(username='itn', password='pw')
        self.user.organizations.set([Organization.objects.create(name='ITN org')])
        self.client.force_login(self.user)

    def mock_gba(self, mock_get, status=200, data=None, body=None):
        if body is None:
            body = json.dumps(data if data is not None else {'type': 'FeatureCollection', 'features': []})
        response = MagicMock(status_code=status)
        response.__enter__.return_value = response
        response.iter_content.return_value = [body.encode()]
        response.raise_for_status.side_effect = (
            requests.HTTPError(f'{status} error') if status >= 400 else None
        )
        mock_get.return_value = response

    def cql_area(self, mock_get):
        # The WKT polygon inside INTERSECTS(GEOMETRY, ...)
        cql = mock_get.call_args.kwargs['params']['cql_filter']
        self.assertTrue(cql.startswith('INTERSECTS(GEOMETRY, POLYGON (('), cql)
        return GEOSGeometry(cql[len('INTERSECTS(GEOMETRY, '):-1], srid=3005)

    @patch('apps.segments.views.requests.get')
    def test_forwards_to_gba_with_key_in_header(self, mock_get):
        self.mock_gba(mock_get, data={'type': 'FeatureCollection', 'features': [{'id': 1}]})

        response = self.client.get('/api/itn', {**MERRITT, 'count': 5})

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()['features'], [{'id': 1}])
        args, kwargs = mock_get.call_args
        self.assertEqual(args[0], 'https://gba.example/wfs')
        self.assertEqual(kwargs['headers']['X-API-KEY'], 'test-key')
        self.assertEqual(kwargs['params']['typeNames'], 'gba:TRANSPORT_LINE')
        self.assertEqual(kwargs['params']['count'], 5)

    @patch('apps.segments.views.requests.get')
    def test_searches_a_circle_around_the_point_in_bc_albers(self, mock_get):
        self.mock_gba(mock_get)

        self.client.get('/api/itn', MERRITT)

        area = self.cql_area(mock_get)
        point = Point(MERRITT['lon'], MERRITT['lat'], srid=4326)
        point.transform(3005)
        self.assertAlmostEqual(area.centroid.distance(point), 0, delta=1)
        # Default radius of 400 m, so the circle is about 800 m across
        xmin, ymin, xmax, ymax = area.extent
        self.assertAlmostEqual(xmax - xmin, 800, delta=2)
        self.assertAlmostEqual(ymax - ymin, 800, delta=2)

    @patch('apps.segments.views.requests.get')
    def test_radius_and_count_are_clamped(self, mock_get):
        self.mock_gba(mock_get)

        self.client.get('/api/itn', {**MERRITT, 'radius': 999999, 'count': 999999})
        self.assertEqual(mock_get.call_args.kwargs['params']['count'], 1000)
        xmin, _, xmax, _ = self.cql_area(mock_get).extent
        self.assertAlmostEqual(xmax - xmin, 4000, delta=5)

        self.client.get('/api/itn', {**MERRITT, 'radius': -50})
        xmin, _, xmax, _ = self.cql_area(mock_get).extent
        self.assertAlmostEqual(xmax - xmin, 2, delta=0.1)

    @patch('apps.segments.views.requests.get')
    def test_rejects_bad_point_without_calling_gba(self, mock_get):
        for params in [
            {}, {'lon': MERRITT['lon']}, {'lat': MERRITT['lat']},
            {'lon': 'abc', 'lat': 50}, {'lon': 'nan', 'lat': 50}, {'lon': 'inf', 'lat': 50},
            {'lon': -200, 'lat': 50}, {'lon': -120, 'lat': 95},
            {'lon': '-120) OR 1=1', 'lat': 50},
            {**MERRITT, 'radius': 'far'}, {**MERRITT, 'count': 'lots'},
        ]:
            response = self.client.get('/api/itn', params)
            self.assertEqual(response.status_code, 400, params)
            self.assertIn('detail', response.json(), params)
        mock_get.assert_not_called()

    @patch('apps.segments.views.requests.get')
    def test_non_json_response_returns_502(self, mock_get):
        self.mock_gba(mock_get, body='<ows:ExceptionReport/>')
        response = self.client.get('/api/itn', MERRITT)
        self.assertEqual(response.status_code, 502)

    @patch('apps.segments.views.requests.get')
    def test_gba_timeout_returns_502(self, mock_get):
        mock_get.side_effect = requests.Timeout('read timed out')
        response = self.client.get('/api/itn', MERRITT)
        self.assertEqual(response.status_code, 502)

    @patch('apps.segments.views.requests.get')
    def test_gba_error_returns_502(self, mock_get):
        self.mock_gba(mock_get, status=401)
        response = self.client.get('/api/itn', MERRITT)
        self.assertEqual(response.status_code, 502)

    # The view's own `time` only: patching time.monotonic itself would also
    # feed these values to the request logging's clock
    @patch('apps.segments.views.time')
    @patch('apps.segments.views.requests.get')
    def test_slow_download_hits_total_deadline(self, mock_get, mock_time):
        self.mock_gba(mock_get)
        mock_get.return_value.iter_content.return_value = [b'{"type": ', b'"FeatureCollection"}']
        mock_time.monotonic.side_effect = [0, 5, 13]  # start, first chunk, second chunk past DEADLINE
        response = self.client.get('/api/itn', MERRITT)
        self.assertEqual(response.status_code, 502)

    def external_lines(self):
        ''' The external lines one lookup logs: (event, level, details) '''

        with capture() as logs:
            self.client.get('/api/itn', MERRITT)
        self.assertNotIn('test-key', str(logs))
        self.assertNotIn('INTERSECTS', str(logs))  # the query
        return [(log['event'], log['log_level'], log) for log in logs if log.get('category') == 'external']

    @patch('apps.segments.views.requests.get')
    def test_call_is_logged(self, mock_get):
        self.mock_gba(mock_get)

        [(event, level, line)] = self.external_lines()

        self.assertEqual((event, level), ('external_request', 'info'))
        self.assertEqual((line['service'], line['method'], line['url'], line['status_code']),
                         ('gba', 'GET', 'https://gba.example/wfs', 200))
        self.assertIn('duration_ms', line)

    @patch('apps.segments.views.requests.get')
    def test_failures_are_logged_by_class(self, mock_get):
        cases = [
            (dict(status=401), [('external_request', 'warning'), ('itn_lookup_failed', 'warning')], 'HTTPError'),
            (dict(status=503), [('external_request', 'error'), ('itn_lookup_failed', 'warning')], 'HTTPError'),
            (dict(body='<ows:ExceptionReport/>'), [('external_request', 'info'), ('itn_lookup_failed', 'warning')],
             'JSONDecodeError'),
        ]
        for gba, expected, error_type in cases:
            self.mock_gba(mock_get, **gba)

            lines = self.external_lines()

            self.assertEqual([(event, level) for event, level, _ in lines], expected, gba)
            self.assertEqual(lines[-1][2]['error_type'], error_type, gba)
            self.assertNotIn('error', lines[-1][2], gba)  # the message quotes the URL

    @patch('apps.segments.views.requests.get')
    def test_no_answer_is_logged(self, mock_get):
        mock_get.side_effect = requests.Timeout('read timed out: https://gba.example/wfs?cql_filter=INTERSECTS')

        lines = self.external_lines()

        self.assertEqual([(event, level) for event, level, _ in lines],
                         [('external_request_failed', 'error'), ('itn_lookup_failed', 'warning')])
        self.assertEqual({line['service'] for _, _, line in lines}, {'gba'})
        self.assertEqual(lines[-1][2]['error_type'], 'Timeout')

    @patch('apps.segments.views.time')
    @patch('apps.segments.views.requests.get')
    def test_download_past_the_deadline_is_logged(self, mock_get, mock_time):
        self.mock_gba(mock_get)
        mock_get.return_value.iter_content.return_value = [b'{"type": ', b'"FeatureCollection"}']
        mock_time.monotonic.side_effect = [0, 5, 13]

        lines = self.external_lines()

        self.assertEqual([(event, level) for event, level, _ in lines],
                         [('external_request', 'info'), ('itn_lookup_failed', 'warning')])
        self.assertEqual(lines[-1][2]['error_type'], 'Timeout')

    @override_settings(GBA_URL='', GBA_API_KEY='')
    def test_unconfigured_is_logged(self):
        self.assertEqual([(event, level) for event, level, _ in self.external_lines()],
                         [('itn_lookup_not_configured', 'warning')])

    @override_settings(GBA_URL='', GBA_API_KEY='')
    def test_unconfigured_returns_503(self):
        response = self.client.get('/api/itn', MERRITT)
        self.assertEqual(response.status_code, 503)

    @patch('apps.segments.views.requests.get')
    def test_requires_sign_in(self, mock_get):
        self.client.logout()
        response = self.client.get('/api/itn', MERRITT)
        self.assertEqual(response.status_code, 403)
        mock_get.assert_not_called()

    @patch('apps.segments.views.requests.get')
    def test_requires_an_organization(self, mock_get):
        self.user.organizations.clear()
        response = self.client.get('/api/itn', MERRITT)
        self.assertEqual(response.status_code, 403)
        mock_get.assert_not_called()


@patch('config.settings.django.SHOW_DEBUG_TOOLBAR', False)
class TestSegmentList(TestCase):
    ''' DBC22-8066: the list doesn't load segment lines or area boundaries, which it doesn't send '''

    def get_segments(self):
        with CaptureQueriesContext(connection) as queries:
            response = self.client.get('/api/segments')

        assert response.status_code == 200, response.content
        sql = ' '.join(query['sql'] for query in queries)
        assert '"segments_segment"."geometry"' not in sql
        assert '"organizations_servicearea"."geometry"' not in sql
        return response.json()

    def test_every_segment_with_its_area(self):
        self.client.force_login(get_user_model().objects.create_superuser(username='admin', password='pw'))

        # segments and areas are loaded by the migrations' fixtures
        expected = {}
        for area in ServiceArea.objects.exclude(parent=None):
            for segment_id in area.segments:
                expected.setdefault(str(segment_id), area.id)

        segments = self.get_segments()

        assert len(segments) == Segment.current.count()
        assert 'geometry' not in segments[0]
        assert {s['id']: s['area'] for s in segments} == {s['id']: expected.get(s['id']) for s in segments}
        assert any(s['area'] for s in segments)

    def test_only_own_areas_segments(self):
        area = ServiceArea.objects.exclude(parent=None).exclude(segments=[]).first()
        user = get_user_model().objects.create_user(username='user')
        organization = Organization.objects.create(name='Org A')
        organization.service_areas.set([area])
        user.organizations.set([organization])
        self.client.force_login(user)

        segments = self.get_segments()

        assert {s['id'] for s in segments} == {str(segment_id) for segment_id in area.segments}

    def test_own_areas_segments_current_versions_only(self):
        area = ServiceArea.objects.exclude(parent=None).exclude(segments=[]).first()
        user = get_user_model().objects.create_user(username='user')
        organization = Organization.objects.create(name='Org A')
        organization.service_areas.set([area])
        user.organizations.set([organization])
        self.client.force_login(user)

        old = Segment.current.get(id=str(area.segments[0]))
        old_uuid = str(old.uuid)
        old.name = 'Renamed'
        old.save()  # new version, with a new uuid

        segments = self.get_segments()

        assert len(segments) == len(area.segments)
        assert old_uuid not in {s['uuid'] for s in segments}
        assert 'Renamed' in {s['name'] for s in segments}
