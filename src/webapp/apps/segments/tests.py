import json
from unittest.mock import MagicMock, patch

import requests

from django.contrib.auth import get_user_model
from django.db.models import QuerySet
from django.test import TestCase, override_settings

from apps.events.enums import EventType
from apps.events.models import Event
from apps.events.tests.notification_utils import approver_permission
from apps.segments.models import ChainUp, Segment


# local .env may enable toolbar; it renders even on json and needs djdt urls
@patch('config.settings.django.SHOW_DEBUG_TOOLBAR', False)
class TestChainUpUpdate(TestCase):
    def setUp(self):
        self.user = get_user_model().objects.create_superuser(username='admin', password='pw')
        self.client.force_login(self.user)
        self.chainup = ChainUp.current.first()  # loaded by segments migration fixture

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
        segment = Segment.current.filter(route=self.chainup.route).exclude(geometry=None).first()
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
        segment = Segment.current.exclude(geometry=None).first()
        coords = segment.geometry.coords
        point = list(coords[len(coords) // 2])
        other = Segment.current.exclude(route=segment.route).first()

        response = self.create(point, route=other.route_id)

        assert response.status_code == 201, response.content
        assert response.json()['route'] == segment.route_id

    def test_create_far_from_roads_rejected(self):
        response = self.create([-131.0, 51.0])  # open Pacific

        assert response.status_code == 400, response.content
        assert b'not a valid Ministry road' in response.content

    def test_route_lookup(self):
        segment = Segment.current.exclude(geometry=None).first()
        lng, lat = segment.geometry.coords[len(segment.geometry.coords) // 2]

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


SQUARE = 'POLYGON((0 0, 10 0, 10 10, 0 10, 0 0))'


@patch('config.settings.django.SHOW_DEBUG_TOOLBAR', False)
@override_settings(GBA_URL='https://gba.example/wfs', GBA_API_KEY='test-key')
class TestITNAPIView(TestCase):
    def setUp(self):
        self.user = get_user_model().objects.create_user(username='itn', password='pw')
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

    @patch('apps.segments.views.requests.get')
    def test_forwards_to_gba_with_key_in_header(self, mock_get):
        self.mock_gba(mock_get, data={'type': 'FeatureCollection', 'features': [{'id': 1}]})

        response = self.client.get('/api/itn', {'geometry': SQUARE, 'count': 5})

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()['features'], [{'id': 1}])
        args, kwargs = mock_get.call_args
        self.assertEqual(args[0], 'https://gba.example/wfs')
        self.assertEqual(kwargs['headers']['X-API-KEY'], 'test-key')
        self.assertEqual(kwargs['params']['typeNames'], 'gba:TRANSPORT_LINE')
        self.assertEqual(kwargs['params']['count'], 5)
        self.assertTrue(kwargs['params']['cql_filter'].startswith('INTERSECTS(GEOMETRY, POLYGON ((0 0'))

    @patch('apps.segments.views.requests.get')
    def test_count_is_clamped(self, mock_get):
        self.mock_gba(mock_get)
        self.client.get('/api/itn', {'geometry': SQUARE, 'count': 999999})
        self.assertEqual(mock_get.call_args.kwargs['params']['count'], 1000)

    @patch('apps.segments.views.requests.get')
    def test_rejects_bad_geometry_without_calling_gba(self, mock_get):
        for geometry in [
            '', 'not wkt', 'POINT(1 1)', "POLYGON((0 0, 1 1)) OR 1=1",
            'POLYGON EMPTY', '{"type": "Nope"}',
        ]:
            response = self.client.get('/api/itn', {'geometry': geometry})
            self.assertEqual(response.status_code, 400, geometry)
            self.assertIn('detail', response.json(), geometry)
        mock_get.assert_not_called()

    @patch('apps.segments.views.requests.get')
    def test_other_srid_is_transformed_and_z_dropped(self, mock_get):
        self.mock_gba(mock_get)
        geometry = 'SRID=4326;POLYGON Z((-120.9 50.14 5, -120.89 50.14 5, -120.89 50.15 5, -120.9 50.14 5))'

        response = self.client.get('/api/itn', {'geometry': geometry})

        self.assertEqual(response.status_code, 200)
        cql = mock_get.call_args.kwargs['params']['cql_filter']
        self.assertTrue(cql.startswith('INTERSECTS(GEOMETRY, POLYGON ((136'), cql)  # BC Albers eastings
        self.assertNotIn(' Z ', cql)

    @patch('apps.segments.views.requests.get')
    def test_non_json_response_returns_502(self, mock_get):
        self.mock_gba(mock_get, body='<ows:ExceptionReport/>')
        response = self.client.get('/api/itn', {'geometry': SQUARE})
        self.assertEqual(response.status_code, 502)

    @patch('apps.segments.views.requests.get')
    def test_gba_timeout_returns_502(self, mock_get):
        mock_get.side_effect = requests.Timeout('read timed out')
        response = self.client.get('/api/itn', {'geometry': SQUARE})
        self.assertEqual(response.status_code, 502)

    @patch('apps.segments.views.requests.get')
    def test_gba_error_returns_502(self, mock_get):
        self.mock_gba(mock_get, status=401)
        response = self.client.get('/api/itn', {'geometry': SQUARE})
        self.assertEqual(response.status_code, 502)

    @patch('apps.segments.views.time.monotonic')
    @patch('apps.segments.views.requests.get')
    def test_slow_download_hits_total_deadline(self, mock_get, mock_monotonic):
        self.mock_gba(mock_get)
        mock_get.return_value.iter_content.return_value = [b'{"type": ', b'"FeatureCollection"}']
        mock_monotonic.side_effect = [0, 5, 13]  # start, first chunk, second chunk past DEADLINE
        response = self.client.get('/api/itn', {'geometry': SQUARE})
        self.assertEqual(response.status_code, 502)

    @override_settings(GBA_URL='', GBA_API_KEY='')
    def test_unconfigured_returns_503(self):
        response = self.client.get('/api/itn', {'geometry': SQUARE})
        self.assertEqual(response.status_code, 503)

    def test_requires_sign_in(self):
        self.client.logout()
        response = self.client.get('/api/itn', {'geometry': SQUARE})
        self.assertEqual(response.status_code, 403)
