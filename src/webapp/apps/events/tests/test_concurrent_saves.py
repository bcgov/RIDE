import datetime
import threading
import time

from django.contrib.auth import get_user_model
from django.contrib.gis.geos import LineString, Point
from django.db import connection, transaction
from django.test import Client, TransactionTestCase

from apps.events.enums import EventType
from apps.events.helpers import get_chainup_next_update
from apps.events.models import Event
from apps.organizations.models import ServiceArea
from apps.segments.models import ChainUp, Route, Segment


class ConcurrentTestCase(TransactionTestCase):
    def wait_until_blocked(self):
        for _ in range(100):
            with connection.cursor() as cursor:
                cursor.execute('SELECT pg_stat_clear_snapshot()')  # cached per transaction
                cursor.execute(
                    'SELECT count(*) FROM pg_stat_activity '
                    "WHERE datname = current_database() AND wait_event_type = 'Lock'"
                )
                if cursor.fetchone()[0]:
                    return
            time.sleep(.05)
        self.fail('second save never waited for the first')


class TestConcurrentSaves(ConcurrentTestCase):
    ''' Overlapping saves of one event leave a single latest approved version '''

    def test_one_latest_approved(self):
        user = get_user_model().objects.create_superuser(username='admin', password='pw')
        Event.objects.create(
            id='RIDE-1', user=user, event_type=EventType.ROAD_CONDITION, from_bulk=True, approved=True,
        )

        # both requests read the event before either saves it
        first, second = Event.current.get(id='RIDE-1'), Event.current.get(id='RIDE-1')
        second.additional = 'changed'  # unchanged saves add no version
        errors = []

        def save_second():
            try:
                second.save()
            except Exception as e:
                errors.append(e)
            finally:
                connection.close()

        thread = threading.Thread(target=save_second)
        with transaction.atomic():
            first.save()
            thread.start()
            self.wait_until_blocked()
        thread.join(10)

        self.assertEqual(errors, [])
        versions = Event.objects.filter(id='RIDE-1').order_by('version')
        self.assertEqual([e.version for e in versions], [0, 1, 2])
        self.assertEqual([e.latest for e in versions], [False, False, True])
        self.assertEqual([e.latest_approved for e in versions], [False, False, True])


class TestConcurrentRequests(ConcurrentTestCase):
    ''' A request that starts while another is being saved acts on what that one saved '''

    event_data = {
        'details': {'severity': 'Minor', 'situation': 0, 'direction': ''},
        'timing': {'nextUpdate': '2050-01-01T00:00:00Z', 'schedules': []},
        'impacts': [], 'restrictions': [], 'conditions': [],
        'delays': {'amount': 0, 'unit': 'minutes'}, 'additional': '', 'external': {}, 'from_bulk': True,
    }

    def setUp(self):
        self.user = get_user_model().objects.create_superuser(username='admin', password='pw')
        start, end = Point(-122.0, 50.0), Point(-122.1, 50.1)
        section = {
            'id': '99999', 'latest': True, 'user': self.user, 'name': 'Test', 'description': 'Highway 999, all of it',
            'route': Route.objects.create(id=99999, name='Highway 999'), 'sorting_order': 1,
            'primary_mp': 0, 'primary_point': start, 'secondary_mp': 1, 'secondary_point': end,
            'geometry': LineString(start, end),
        }
        self.segment = Segment.objects.create(**section)
        area = ServiceArea.objects.create(id=32000, name='Test', sortingOrder=1)
        self.chainup = ChainUp.objects.create(**section, area=area)

        # logged in here, as logging in locks the user until the request is committed
        self.other_client = Client()
        for client in (self.client, self.other_client):
            client.force_login(self.user)

    def send(self, method, path, data, client=None):
        return getattr(client or self.client, method)(f'/api/{path}', data, content_type='application/json')

    def overlap(self, first, second):
        ''' Send the second request before the first one is committed '''

        responses = []

        def send_second():
            try:
                responses.append(self.send(*second, client=self.other_client))
            finally:
                connection.close()

        thread = threading.Thread(target=send_second)
        with transaction.atomic():
            responses.append(self.send(*first))
            thread.start()
            self.wait_until_blocked()
        thread.join(10)

        self.assertEqual([r.status_code // 100 for r in responses], [2, 2])
        return responses

    def toggle(self, **active):
        data = {'chainupPks': [str(self.chainup.uuid)], 'eventData': self.event_data, **active}
        return 'post', 'chainup-events/toggle', data

    def publish(self):
        event_data = {
            **self.event_data, 'type': 'ROAD_CONDITION', 'conditions': [{'id': 99999, 'label': 'Test'}],
        }
        data = {'segPks': [str(self.segment.uuid)], 'eventData': event_data}
        return 'post', 'rcs/bulk_update', data

    def assert_events(self, *statuses):
        self.assertEqual(list(Event.current.values_list('status', flat=True)), list(statuses))

    def test_enable_chainup(self):
        self.overlap(self.toggle(active=True), self.toggle(active=True))
        self.assert_events('Active')

    def test_enabled_chainup_stays_enabled(self):
        for _ in range(2):
            self.send(*self.toggle(active=True))
        self.assert_events('Active')

    def test_disable_chainup(self):
        self.send(*self.toggle(active=True))
        self.overlap(self.toggle(active=False), self.toggle(active=False))
        self.assert_events('Inactive')

    def test_toggle_without_active(self):
        self.send(*self.toggle())
        self.assert_events('Active')
        self.send(*self.toggle())
        self.assert_events('Inactive')

    def test_active_must_be_boolean(self):
        self.assertEqual(self.send(*self.toggle(active='yes')).status_code, 400)

    def test_reconfirm_does_not_undo_disabling_chainup(self):
        self.send(*self.toggle(active=True))
        self.overlap(
            self.toggle(active=False),
            self.reconfirm(),
        )
        self.assert_events('Inactive')

    def reconfirm(self):
        return 'post', 'chainup-events/reconfirm', {'chainupPks': [str(self.chainup.uuid)]}

    def backdate(self, **ago):
        ''' Make the chain-up's versions look confirmed that long ago '''

        Event.objects.update(next_update=get_chainup_next_update() - datetime.timedelta(**ago))

    def test_repeated_chainup_reconfirm(self):
        self.send(*self.toggle(active=True))
        self.backdate(hours=1)
        self.overlap(self.reconfirm(), self.reconfirm())
        response = self.send(*self.reconfirm())
        self.assertEqual(response.status_code, 202)
        self.assertEqual(len(response.json()['data']), 1)
        self.assertEqual(Event.objects.count(), 2)  # enabled, reconfirmed once

        self.backdate(minutes=2)
        self.send(*self.reconfirm())
        self.assertEqual(Event.objects.count(), 3)

    def test_reconfirming_duplicated_chainup(self):
        self.send(*self.toggle(active=True))
        self.backdate(hours=1)
        self.send(*self.reconfirm())
        Event.objects.update(latest_approved=True)
        self.backdate(hours=1)

        response = self.send(*self.reconfirm())
        self.assertEqual(len(response.json()['data']), 1)
        self.assertEqual(Event.objects.count(), 3)  # one more version, not one per duplicate
        self.assert_events('Active')

    def test_reconfirm_during_cooldown_returns_cleared_chainup(self):
        self.send(*self.toggle(active=True))
        clear = 'patch', f'events/{Event.current.get().id}', {'status': 'Inactive'}
        responses = self.overlap(clear, self.reconfirm())
        self.assertEqual(responses[1].json()['data'][0]['status'], 'Inactive')
        self.assert_events('Inactive')

    def test_publish_conditions(self):
        self.overlap(self.publish(), self.publish())
        self.assert_events('Active')

    def test_reconfirm_does_not_undo_clear(self):
        self.send(*self.publish())
        data = {'eventPks': [str(Event.current.get().uuid)]}
        self.overlap(('post', 'rcs/clear', data), ('post', 'rcs/confirm', data))
        self.assert_events('Inactive')

    def test_clear_after_reconfirm(self):
        self.send(*self.publish())
        data = {'eventPks': [str(Event.current.get().uuid)]}
        self.overlap(('post', 'rcs/confirm', data), ('post', 'rcs/clear', data))
        self.assert_events('Inactive')

    def test_event_reconfirm_does_not_undo_clear(self):
        self.send(*self.publish())
        path = f'events/{Event.current.get().id}'
        self.overlap(
            ('patch', path, {'status': 'Inactive'}),
            ('patch', path, {'timing': {'nextUpdate': '2050-01-02T00:00:00Z'}}),
        )
        self.assert_events('Inactive')

    def test_saving_duplicated_event(self):
        for path, status in (('confirm', 'Active'), ('clear', 'Inactive')):
            for _ in range(2):
                self.send(*self.publish())
            event = Event.current.get()
            Event.objects.filter(id=event.id).update(latest_approved=True)

            response = self.send('post', f'rcs/{path}', {'eventPks': [str(event.uuid)]})
            self.assertEqual(response.status_code, 202)
            self.assert_events(status)

    def test_clearing_duplicate_of_cleared_event(self):
        self.send(*self.publish())
        active = Event.current.get()
        self.send('post', 'rcs/clear', {'eventPks': [str(active.uuid)]})
        Event.objects.filter(uuid=active.uuid).update(latest_approved=True)

        self.send('post', 'rcs/clear', {'eventPks': [str(active.uuid)]})
        self.assert_events('Inactive')
