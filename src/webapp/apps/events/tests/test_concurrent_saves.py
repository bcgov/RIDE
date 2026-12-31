import threading
import time
from unittest.mock import patch

from django.contrib.auth import get_user_model
from django.contrib.gis.geos import LineString, Point
from django.db import connection, transaction
from django.test import Client, TransactionTestCase

from apps.events.enums import EventType
from apps.events.models import Event, Note
from apps.events import views
from apps.events.serializers import ChainUpEventSerializer, RcSerializer
from apps.events.views import Events, Notes
from apps.organizations.models import Organization, ServiceArea
from apps.organizations.views import OrganizationAPIView
from apps.segments.models import ChainUp, Route, Segment
from apps.segments.views import ChainUpAPIView
from apps.shared.models import VersionedModel
from apps.users.serializers import RIDEUserSerializer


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
            ('post', 'chainup-events/reconfirm', {'chainupPks': [str(self.chainup.uuid)]}),
        )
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


class TestThreadedSaves(TransactionTestCase):
    ''' DBC22-8102: requests run on threads, so one event can be saved twice at once '''

    def test_versions_follow_each_other(self):
        user = get_user_model().objects.create_user(username='user', email='user@gov.bc.ca')
        Event.objects.create(id='RIDE-1', user=user, event_type=EventType.INCIDENT, approved=True)

        # both saves have the first version before either saves
        loaded = threading.Barrier(2, timeout=10)
        # the first to save waits, holding its transaction open, for the
        # other to catch up; with saves one at a time the other can't
        saving = threading.Barrier(2, timeout=1)
        errors = []
        unchanged_since = VersionedModel.unchanged_since

        def meet_then_compare(event, last):
            try:
                saving.wait()
            except threading.BrokenBarrierError:
                pass
            return unchanged_since(event, last)

        def save(text):
            try:
                event = Event.current.get(id='RIDE-1')
                event.additional = text
                loaded.wait()
                event.save()
            except Exception as e:
                errors.append(e)
            finally:
                connection.close()

        with patch.object(VersionedModel, 'unchanged_since', meet_then_compare):
            threads = [threading.Thread(target=save, args=(text,)) for text in ('one', 'two')]
            for thread in threads:
                thread.start()
            for thread in threads:
                thread.join()

        assert errors == []
        versions = Event.objects.filter(id='RIDE-1').order_by('version')
        assert [event.version for event in versions] == [0, 1, 2]
        assert [event.latest for event in versions] == [False, False, True]
        assert [event.latest_approved for event in versions] == [False, False, True]
        assert {event.additional for event in versions[1:]} == {'one', 'two'}


@patch('config.settings.django.SHOW_DEBUG_TOOLBAR', False)
class TestThreadedRequests(TransactionTestCase):
    ''' DBC22-8102: what a request reads can't change before it saves '''

    RC = {
        'type': 'ROAD_CONDITION', 'from_bulk': True, 'conditions': [{'id': 1, 'label': 'Compact snow'}],
        'details': {'direction': 'Both directions', 'severity': 'Minor', 'category': None, 'situation': 0},
        'timing': {'nextUpdate': '2099-01-01T00:00:00Z', 'startTime': None, 'endTime': None, 'schedules': []},
        'delays': {'amount': 0, 'unit': 'minutes'}, 'impacts': [], 'restrictions': [], 'additional': '',
        'external': {'url': ''},
    }

    def setUp(self):
        self.user = get_user_model().objects.create_superuser(username='admin', password='pw')
        # ids unlike the migrations' fixtures, which are there until the first
        # test of this kind empties the database
        line = LineString((-123.0, 49.5), (-123.1, 49.6), srid=4326)
        located = {
            'route': Route.objects.create(id=9001, name='Highway 9001'), 'user': self.user, 'sorting_order': 1,
            'primary_mp': 0, 'primary_point': Point(line[0], srid=4326),
            'secondary_mp': 1, 'secondary_point': Point(line[1], srid=4326), 'geometry': line,
        }
        self.segment = Segment.objects.create(id='9001', name='Segment', description='Highway 9001, Here to There', **located)
        self.area = ServiceArea.objects.create(id=9001, name='Area', sortingOrder=9001)
        self.chainup = ChainUp.objects.create(id='9001', name='Chain-up', area=self.area, **located)

    def at_once(self, *requests, meet_at, after=False):
        '''
        Send (method, url, data) requests at once; return their responses.

        Each stops at the meet_at method (or after it), which is between
        reading and saving, until the other gets there too.  Where only one
        can be between the two, it goes on after a second.
        '''

        view, name = meet_at
        original = getattr(view, name)
        both = threading.Barrier(2, timeout=1)

        def meet(*args, **kwargs):
            result = original(*args, **kwargs) if after else None
            try:
                both.wait()
            except threading.BrokenBarrierError:
                pass
            return result if after else original(*args, **kwargs)

        responses = [None] * len(requests)

        def send(i, method, url, data):
            try:
                client = Client(raise_request_exception=False)
                client.force_login(self.user)
                responses[i] = getattr(client, method)(url, data, content_type='application/json')
            finally:
                connection.close()

        with patch.object(view, name, meet):
            threads = [threading.Thread(target=send, args=(i, *request)) for i, request in enumerate(requests)]
            for thread in threads:
                thread.start()
            for thread in threads:
                thread.join()

        return responses

    def create_rc(self):
        return Event.objects.create(
            id='RIDE-1', user=self.user, event_type=EventType.ROAD_CONDITION, from_bulk=True, status='Active',
            approved=True, segment=self.segment, conditions=self.RC['conditions'],
            start={'coords': [-123.0, 49.5]},
        )

    def test_clear_and_edit_both_kept(self):
        Event.objects.create(id='RIDE-1', user=self.user, event_type=EventType.INCIDENT, approved=True,
                             status='Active', start={'coords': [-123.0, 49.5]})

        responses = self.at_once(
            ('patch', '/api/events/RIDE-1', {'status': 'Inactive'}),
            ('patch', '/api/events/RIDE-1', {'additional': 'edited'}),
            meet_at=(Events, 'get_object'), after=True,
        )

        assert [r.status_code for r in responses] == [200, 200], [r.content for r in responses]
        event = Event.current.get(id='RIDE-1')
        assert (event.status, event.additional, event.version) == ('Inactive', 'edited', 2)

    def test_bulk_clear_and_edit_both_kept(self):
        rc = self.create_rc()

        responses = self.at_once(
            ('post', '/api/rcs/clear', {'eventPks': [str(rc.uuid)]}),
            ('patch', '/api/events/RIDE-1', {'additional': 'edited'}),
            meet_at=(Event, 'save'),
        )

        assert [r.status_code for r in responses] == [202, 200], [r.content for r in responses]
        event = Event.current.get(id='RIDE-1')
        assert (event.status, event.additional) == ('Inactive', 'edited')

    def test_cleared_once(self):
        rc = self.create_rc()
        clear = ('post', '/api/rcs/clear', {'eventPks': [str(rc.uuid)]})

        responses = self.at_once(clear, clear, meet_at=(views, 'validate_allowed_segments'))

        assert [r.json()['data'][0]['status'] for r in responses] == ['Inactive', 'Inactive'], [r.content for r in responses]
        assert Event.current.get(id='RIDE-1').version == 1

    def test_one_road_condition_per_segment(self):
        publish = ('post', '/api/rcs/bulk_update', {'segPks': [str(self.segment.uuid)], 'eventData': self.RC})

        responses = self.at_once(publish, publish, meet_at=(RcSerializer, 'is_valid'))

        assert [len(r.json()['data']) for r in responses] == [1, 1], [r.content for r in responses]
        assert Event.current.filter(segment=self.segment, status='Active').count() == 1

    def test_one_event_per_chainup(self):
        toggle = ('post', '/api/chainup-events/toggle', {
            'chainupPks': [str(self.chainup.uuid)], 'eventData': {**self.RC, 'type': 'CHAIN_UP', 'conditions': []}})

        responses = self.at_once(toggle, toggle, meet_at=(ChainUpEventSerializer, 'is_valid'))

        assert [len(r.json()['data']) for r in responses] == [1, 1], [r.content for r in responses]
        # on, then off
        event = Event.current.get(chainup=self.chainup)
        assert (event.status, event.version) == ('Inactive', 1)

    def test_chainup_not_changed_while_switched_on(self):
        url = f'/api/chainups/{self.chainup.uuid}'
        toggle = ('post', '/api/chainup-events/toggle', {
            'chainupPks': [str(self.chainup.uuid)], 'eventData': {**self.RC, 'type': 'CHAIN_UP', 'conditions': []}})

        # whichever is first, the other is refused
        for change in (('patch', url, {'name': 'Renamed'}), ('delete', url, {})):
            with self.subTest(change[0]):
                Event.objects.all().delete()
                ChainUp.objects.exclude(uuid=self.chainup.uuid).delete()
                ChainUp.objects.update(latest=True)

                responses = self.at_once(toggle, change, meet_at=(ChainUpEventSerializer, 'is_valid'))

                codes = [r.status_code for r in responses]
                assert codes in ([202, 400], [409, 200], [409, 204]), [r.content for r in responses]
                for event in Event.current.filter(status='Active'):
                    assert event.chainup.latest
                    assert not event.chainup.deleted

    def test_changed_chainup_not_switched_on(self):
        self.client.force_login(self.user)
        old = str(self.chainup.uuid)
        toggle = {'chainupPks': [old], 'eventData': {**self.RC, 'type': 'CHAIN_UP', 'conditions': []}}
        url = '/api/chainup-events/toggle'

        renamed = self.client.patch(f'/api/chainups/{old}', {'name': 'Renamed'}, content_type='application/json').json()
        response = self.client.post(url, toggle, content_type='application/json')
        assert response.status_code == 409
        assert 'reload' in response.json()['detail']

        self.client.delete(f'/api/chainups/{renamed["uuid"]}')
        deleted = ChainUp.objects.get(id=self.chainup.id, latest=True)
        response = self.client.post(url, {**toggle, 'chainupPks': [str(deleted.uuid)]}, content_type='application/json')
        assert response.status_code == 409
        assert not Event.objects.exists()

    def test_busy_batch(self):
        ''' clearing changes nothing; publishing answers with what it saved '''

        other = Segment.objects.get(uuid=self.segment.uuid)
        other.pk, other.id, other._state.adding = None, '9002', True
        other.save()
        first = self.create_rc()
        second = Event.objects.create(
            id='RIDE-2', user=self.user, event_type=EventType.ROAD_CONDITION, from_bulk=True, status='Active',
            approved=True, segment=other, conditions=self.RC['conditions'], start={'coords': [-123.0, 49.5]})
        pks = {'eventPks': [str(first.uuid), str(second.uuid)]}

        with patch('apps.shared.models.LOCK_TIMEOUT', '100ms'), transaction.atomic():
            Event.lock_versions('RIDE-2')
            clear, confirm = [self.at_once(('post', f'/api/rcs/{name}', pks), meet_at=(RcSerializer, 'is_valid'))[0]
                              for name in ('clear', 'confirm')]
            assert Event.current.filter(status='Active', version=0).count() == 2

            publish = self.at_once(('post', '/api/rcs/bulk_update', {
                'segPks': [str(self.segment.uuid), str(other.uuid)],
                'eventData': {**self.RC, 'additional': 'new'},
            }), meet_at=(RcSerializer, 'is_valid'))[0]

        assert [clear.status_code, confirm.status_code, publish.status_code] == [503, 503, 503]
        assert [rc['id'] for rc in publish.json()['data']] == ['RIDE-1']
        assert Event.current.get(id='RIDE-1').additional == 'new'

    def test_deleted_note_stays_deleted(self):
        Event.objects.create(id='RIDE-1', user=self.user, event_type=EventType.INCIDENT)
        Note.objects.create(id='100000', event='RIDE-1', text='note', user=self.user)

        responses = self.at_once(
            ('patch', '/api/notes/100000', {'text': 'edited'}), ('delete', '/api/notes/100000', {}),
            meet_at=(Notes, 'get_object'), after=True,
        )

        assert [r.status_code for r in responses] in ([200, 204], [404, 204]), [r.content for r in responses]
        assert not Note.current.exists()

    def test_user_not_added_to_deleted_organization(self):
        organization = Organization.objects.create(name='Empty')
        user = get_user_model().objects.create_user(username='user', email='user@gov.bc.ca')
        original = OrganizationAPIView.perform_destroy
        added = []

        def add_user():
            try:
                client = Client(raise_request_exception=False)
                client.force_login(self.user)
                added.append(client.patch(f'/api/users/{user.pk}', {'organizations': [organization.pk]},
                                          content_type='application/json'))
            finally:
                connection.close()

        thread = threading.Thread(target=add_user)

        def destroy(*args):  # its users have been counted
            thread.start()
            thread.join(1)
            return original(*args)

        self.client.force_login(self.user)
        with patch.object(OrganizationAPIView, 'perform_destroy', destroy):
            deleted = self.client.delete(f'/api/organizations/{organization.pk}')
        thread.join()

        # not told that the user was added
        assert deleted.status_code == 204, deleted.content
        assert added[0].status_code != 200, added[0].content

    def test_waiting_is_limited(self):
        toggle = ('post', '/api/chainup-events/toggle', {'chainupPks': [], 'eventData': {}})

        with patch('apps.shared.models.LOCK_TIMEOUT', '100ms'), transaction.atomic():
            Event.lock_ids()
            responses = self.at_once(toggle, meet_at=(ChainUpEventSerializer, 'is_valid'))

        assert responses[0].status_code == 503
        assert 'try again' in responses[0].json()['detail']

        # not the user making the request: signing in writes to its row
        user = get_user_model().objects.create_user(username='user', email='user@gov.bc.ca')
        with patch('apps.shared.models.LOCK_TIMEOUT', '100ms'), transaction.atomic():
            get_user_model().objects.select_for_update().get(pk=user.pk)
            edit = ('patch', f'/api/users/{user.pk}', {'first_name': 'Edited'})
            responses = self.at_once(edit, meet_at=(RIDEUserSerializer, 'is_valid'))

        assert responses[0].status_code == 503

    def test_disable_and_edit_user_both_kept(self):
        user = get_user_model().objects.create_user(username='user', email='user@gov.bc.ca')

        responses = self.at_once(
            ('patch', f'/api/users/{user.pk}', {'is_active': False}),
            ('patch', f'/api/users/{user.pk}', {'first_name': 'Edited', 'is_approver': True}),
            meet_at=(RIDEUserSerializer, 'is_valid'),
        )

        assert [r.status_code for r in responses] == [200, 200], [r.content for r in responses]
        user.refresh_from_db()
        assert (user.is_active, user.first_name) == (False, 'Edited')

    def test_one_chainup_per_location(self):
        create = ('post', '/api/chainups', {
            'name': 'New', 'description': 'Somewhere', 'direction': 'EASTBOUND', 'area': self.area.id,
            'primary_point': {'type': 'Point', 'coordinates': [-123.05, 49.55]}})

        responses = self.at_once(create, create, meet_at=(ChainUpAPIView, 'nearest_segment'))

        assert sorted(r.status_code for r in responses) == [201, 400], [r.content for r in responses]
        assert ChainUp.current.filter(name='New').count() == 1
