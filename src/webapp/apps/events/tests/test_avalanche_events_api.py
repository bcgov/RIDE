from datetime import datetime, timedelta, timezone
from unittest.mock import patch

from allauth.socialaccount.models import SocialAccount
from django.db import connection
from django.test.utils import CaptureQueriesContext
from rest_framework.exceptions import ValidationError

from apps.events.models import Event
from apps.events.tests.test_avalanche_events import PLANNED, AvalancheEventTestCase

LIST_URL = '/api/avalanche-events'


class AvalancheEventsAPITestCase(AvalancheEventTestCase):
    def ad_hoc(self, category='Avalanche', coords=None, user=None):
        ''' An event added on the Events map, not linked to an area '''

        start = list(coords or self.coords['mid1'])
        payload = self.payload()
        del payload['location']['avalanche']
        payload['location'] = {'start': {'name': 'Hwy 1', 'coords': start}, 'end': None}
        payload['details']['category'] = category
        payload['geometry'] = {'type': 'GeometryCollection', 'geometries': [{'type': 'Point', 'coordinates': start}]}

        self.client.force_login(user or self.superuser)
        response = self.client.post('/api/events', payload, content_type='application/json')
        assert response.status_code == 201, response.content
        return response.json()

    def rows(self, user=None):
        self.client.force_login(user or self.approver)
        response = self.client.get(LIST_URL)
        assert response.status_code == 200, response.content
        ids = [row['id'] for row in response.json()]
        assert len(ids) == len(set(ids)), ids  # one row per event
        return {row['id']: row for row in response.json()}


class TestList(AvalancheEventsAPITestCase):
    def test_anonymous_forbidden(self):
        assert self.client.get(LIST_URL).status_code == 403

    def test_non_approver_forbidden(self):
        self.client.force_login(self.user)
        assert self.client.get(LIST_URL).status_code == 403

    def test_area_and_ad_hoc_events_listed(self):
        linked = self.create(start='start', end='mid1')
        ad_hoc = self.ad_hoc()

        rows = self.rows()
        assert set(rows) == {linked['id'], ad_hoc['id']}

        row = rows[linked['id']]
        assert row['avalanche'] == {
            'area': {
                'id': '100000',
                'name': 'Bear Pass',
                'route': self.area.route_id,
                'highway': 'Highway 1',
                'service_area': self.service_area.id,
            },
            'start': {'id': 'start', 'name': 'American Creek', 'description': ''},
            'end': {'id': 'mid1', 'name': 'Dahlie Creek', 'description': '0.5km north of Bear River'},
        }
        assert row['highway'] == 'Highway 1'
        # the full event, as /api/events has it
        assert row['location']['avalanche'] == {'area': '100000', 'start': 'start', 'end': 'mid1'}
        assert row['details']['category'] == 'Avalanche'
        assert (row['awaiting_approval'], row['clearing_requested']) == (False, False)

        row = rows[ad_hoc['id']]
        assert row['avalanche'] is None
        assert row['highway'] == 'Highway 1'

    def test_others_left_out(self):
        self.ad_hoc(category='Hazard')
        cleared = self.create()
        assert self.patch(cleared['id'], {'status': 'Inactive'}).status_code == 200
        elsewhere = self.ad_hoc(coords=self.other_service_area.geometry.point_on_surface.coords)

        assert self.rows() == {}
        assert set(self.rows(self.outsider)) == {elsewhere['id']}

    def test_superuser_sees_all(self):
        here = self.ad_hoc()
        elsewhere = self.ad_hoc(coords=self.other_service_area.geometry.point_on_surface.coords)

        assert set(self.rows(self.superuser)) == {here['id'], elsewhere['id']}

    def test_pending_version_listed_once_and_flagged(self):
        event = self.create()
        assert self.patch(event['id'], {'details': {'severity': 'Major'}}, user=self.user).status_code == 200

        rows = self.rows()
        assert list(rows) == [event['id']]
        row = rows[event['id']]
        assert row['version'] == 1
        assert row['details']['severity'] == 'Major'
        assert (row['awaiting_approval'], row['clearing_requested']) == (True, False)

    def test_new_pending_event_flagged(self):
        event = self.create(user=self.user, severity='Major')

        assert self.rows()[event['id']]['awaiting_approval'] is True

    def test_clear_request_flagged(self):
        event = self.create(severity='Major')
        assert self.patch(event['id'], {'status': 'Inactive'}, user=self.user).status_code == 200

        row = self.rows()[event['id']]
        assert row['status'] == 'Inactive'
        assert (row['awaiting_approval'], row['clearing_requested']) == (False, True)

    def test_first_reported_and_last_updated(self):
        event = self.create(user=self.user)
        # after signing in, as signing in with a social account refreshes its token
        SocialAccount.objects.create(user=self.user, provider='idir', uid='user',
                                     extra_data={'userinfo': {'idir_username': 'IDIR_USER'}})
        assert self.patch(event['id'], {'details': {'severity': 'Major'}}, user=self.superuser).status_code == 200

        row = self.rows()[event['id']]
        assert row['first_reported']['user'] == {
            'id': self.user.id, 'first_name': '', 'last_name': '', 'username': 'IDIR_USER',
        }
        # to the second, as a datetime outside a model field renders to the millisecond
        assert row['first_reported']['date'][:19] == event['created'][:19]
        # without a social account, the RIDE username
        assert row['last_updated_by'] == {
            'id': self.superuser.id, 'first_name': '', 'last_name': '', 'username': 'admin',
        }
        assert row['last_updated'] != event['last_updated']

    def test_point_from_the_event_when_gone_from_the_area(self):
        event = self.create(start='start', end='mid1')
        self.area.points = [point for point in self.area.points if point['id'] != 'mid1']
        self.area.save()

        row = self.rows()[event['id']]
        assert row['avalanche']['end'] == {
            'id': 'mid1', 'name': 'Dahlie Creek', 'description': '0.5km north of Bear River',
        }

    def test_queries_do_not_grow_with_rows(self):
        self.create(start='start', end='mid1')
        self.client.force_login(self.approver)
        with CaptureQueriesContext(connection) as one_row:
            assert len(self.client.get(LIST_URL).json()) == 1
        count = len(one_row)  # read now, as it is read from the query log, which later requests clear

        self.create(start='mid2', end='end', user=self.user)
        self.ad_hoc()
        self.client.force_login(self.approver)
        with self.assertNumQueries(count):
            assert len(self.client.get(LIST_URL).json()) == 3


class TestReconfirm(AvalancheEventsAPITestCase):
    def reconfirm(self, event_id, user=None):
        self.client.force_login(user or self.approver)
        return self.client.post(f'{LIST_URL}/{event_id}/reconfirm')

    def timing(self, next_update=None, end_time=None, start_time=None):
        return {'nextUpdate': next_update, 'startTime': start_time, 'endTime': end_time, 'schedules': []}

    def assert_moved(self, severity, hours):
        event = self.create(user=self.user, severity='Minor', timing=self.timing(next_update='2025-01-01T00:00:00Z'))
        if severity == 'Major':
            assert self.patch(event['id'], {'details': {'severity': 'Major'}}).status_code == 200

        before = datetime.now(timezone.utc).replace(microsecond=0)
        response = self.reconfirm(event['id'])
        assert response.status_code == 200, response.content

        row = response.json()
        next_update = datetime.fromisoformat(row['timing']['nextUpdate'])
        assert before + timedelta(hours=hours) <= next_update <= datetime.now(timezone.utc) + timedelta(hours=hours)
        assert row['last_updated_by']['id'] == self.approver.id
        assert row['first_reported']['user']['id'] == self.user.id

        saved = self.latest(event['id'])
        assert saved.user == self.approver
        assert saved.meta['source'] == 'reconfirm_avalanche'
        assert saved.approved

    def test_major_incident_an_hour(self):
        self.assert_moved('Major', 1)

    def test_minor_incident_three_hours(self):
        self.assert_moved('Minor', 3)

    def test_planned_event_keeps_its_times(self):
        event = self.create(event_type=PLANNED, timing=self.timing(
            start_time='2025-01-01T00:00:00Z', end_time='2099-01-01T00:00:00Z',
        ))
        response = self.reconfirm(event['id'])
        assert response.status_code == 200, response.content

        saved = self.latest(event['id'])
        assert saved.version == 1
        assert saved.next_update is None
        assert saved.start_time == datetime(2025, 1, 1, tzinfo=timezone.utc)
        assert saved.end_time == datetime(2099, 1, 1, tzinfo=timezone.utc)
        assert saved.user == self.approver
        assert saved.meta['source'] == 'reconfirm_avalanche'

    def test_end_time_only_incident_keeps_its_times(self):
        event = self.create(timing=self.timing(end_time='2099-01-01T00:00:00Z'))
        assert self.reconfirm(event['id']).status_code == 200

        saved = self.latest(event['id'])
        assert saved.version == 1
        assert saved.next_update is None
        assert saved.end_time == datetime(2099, 1, 1, tzinfo=timezone.utc)

    def test_each_reconfirm_a_new_version(self):
        event = self.create()
        assert self.reconfirm(event['id']).status_code == 200
        assert self.reconfirm(event['id']).status_code == 200

        assert self.latest(event['id']).version == 2

    def test_pending_change_refused(self):
        event = self.create()
        assert self.patch(event['id'], {'details': {'severity': 'Major'}}, user=self.user).status_code == 200

        response = self.reconfirm(event['id'])
        assert response.status_code == 400
        assert response.json() == {'detail': 'Approve or reject the change awaiting approval first'}
        assert self.latest(event['id']).version == 1

    def test_clear_request_refused(self):
        event = self.create(severity='Major')
        assert self.patch(event['id'], {'status': 'Inactive'}, user=self.user).status_code == 200

        response = self.reconfirm(event['id'])
        assert response.status_code == 400
        assert response.json() == {'detail': 'Only active events can be reconfirmed'}
        assert self.latest(event['id']).version == 1

    def test_cleared_event_not_found(self):
        event = self.create()
        assert self.patch(event['id'], {'status': 'Inactive'}).status_code == 200

        assert self.reconfirm(event['id']).status_code == 404

    def test_outside_service_area_not_found(self):
        event = self.create()

        assert self.reconfirm(event['id'], user=self.outsider).status_code == 404
        assert self.latest(event['id']).version == 0

    def test_non_approver_forbidden(self):
        event = self.create()

        assert self.reconfirm(event['id'], user=self.user).status_code == 403
        assert self.latest(event['id']).version == 0

    def test_sync_failure_saves_nothing(self):
        event = self.create(user=self.superuser)

        with patch('apps.events.models._is_sync_disabled', return_value=False), \
                patch('apps.events.models.queue_open511_data_sync',
                      side_effect=ValidationError({'open511': ['Road not found']})) as sync:
            response = self.reconfirm(event['id'])

        sync.assert_called_once()
        assert response.status_code == 400
        assert response.json() == {'open511': ['Road not found']}
        assert Event.objects.filter(id=event['id']).count() == 1
        assert self.latest(event['id']).user == self.superuser
        assert self.latest(event['id']).meta.get('source') != 'reconfirm_avalanche'
