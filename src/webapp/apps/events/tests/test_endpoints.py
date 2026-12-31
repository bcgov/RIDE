from unittest.mock import patch

from django.contrib.auth import get_user_model
from django.contrib.gis.geos import GeometryCollection, Point
from django.test import TestCase

from apps.events.enums import EventType
from apps.events.helpers import get_ride_event_data
from apps.events.models import Event, Note
from apps.events.serializers import DriveBCChainupSerializer, DriveBCEventSerializer
from apps.organizations.models import Organization, ServiceArea
from apps.segments.models import ChainUp, Segment


# local .env may enable toolbar; it renders even on json and needs djdt urls
@patch('config.settings.django.SHOW_DEBUG_TOOLBAR', False)
class TestEventEndpoints(TestCase):
    '''
    DBC22-8073: events/relevant is public for DriveBC with only the fields it
    reads; RIDE's full detail is for users in an organization
    '''

    def setUp(self):
        User = get_user_model()

        org = Organization.objects.create(name='Org A')
        self.verified = User.objects.create_user(username='verified', email='verified@gov.bc.ca')
        self.verified.organizations.set([org])
        self.unverified = User.objects.create_user(username='unverified', email='new@example.com')

        # RIDE-1: approved, then changed and awaiting approval; RIDE-2: never approved
        Event.objects.create(id='RIDE-1', version=0, user=self.verified, event_type=EventType.INCIDENT,
                             approved=True, latest=False, latest_approved=True, additional='approved')
        Event.objects.create(id='RIDE-1', version=1, user=self.verified, event_type=EventType.INCIDENT,
                             approved=False, latest=True, latest_approved=False, additional='pending')
        Event.objects.create(id='RIDE-2', version=0, user=self.verified, event_type=EventType.INCIDENT,
                             approved=False, latest=True, latest_approved=False)
        Note.objects.create(id='1', event='RIDE-1', text='internal', user=self.verified, latest=True)

    def logins(self):
        ''' anonymous, then a user in no organization '''

        self.client.logout()
        yield 'anonymous'
        self.client.force_login(self.unverified)
        yield 'unverified'

    def test_relevant_is_public_with_driveBC_fields_only(self):
        for login in self.logins():
            events = self.client.get('/api/events/relevant').json()

            assert [(e['id'], e['additional']) for e in events] == [('RIDE-1', 'approved')], login
            assert set(events[0]) == {
                'id', 'type', 'status', 'latest_approved', 'description', 'created', 'last_updated',
                'route_projection', 'geometry', 'additional', 'impacts', 'restrictions', 'conditions',
                'details', 'location', 'timing', 'delays', 'external',
            }, login

    def test_relevant_segment_and_chainup_names_only(self):
        segment = Segment.current.first()  # from the migrations fixtures
        chainup = ChainUp.current.first()
        Event.objects.create(id='RIDE-3', user=self.verified, event_type=EventType.ROAD_CONDITION,
                             segment=segment, approved=True, latest=True, latest_approved=True)
        Event.objects.create(id='RIDE-4', user=self.verified, event_type=EventType.CHAIN_UP,
                             chainup=chainup, approved=True, latest=True, latest_approved=True)

        events = {event['id']: event for event in self.client.get('/api/events/relevant').json()}

        assert set(events['RIDE-3']['segment']) == {'name', 'description'}
        assert set(events['RIDE-4']['chainup']) == {'name', 'description', 'direction'}

    def test_relevant_gives_driveBC_what_it_reads(self):
        ''' public events parse into DriveBC's fields as the full ones do '''

        segment = Segment.current.first()  # from the migrations fixtures
        chainup = ChainUp.current.first()
        start = {'name': 'Highway 97', 'coords': [-123.36, 48.43],
                 'nearby': [{'name': 'Quesnel', 'phrase': '30 km South of Quesnel', 'include': True}]}
        events = [
            Event.objects.create(id='RIDE-5', user=self.verified, event_type=EventType.INCIDENT,
                                 start=start, situation=105, direction='Northbound',
                                 impacts=[{'id': 1, 'label': 'Closed', 'closed': True}],
                                 geometry=GeometryCollection(Point(-123.36, 48.43)),
                                 approved=True, latest=True, latest_approved=True),
            Event.objects.create(id='RIDE-6', user=self.verified, event_type=EventType.ROAD_CONDITION,
                                 segment=segment, geometry=GeometryCollection(segment.geometry),
                                 approved=True, latest=True, latest_approved=True),
            Event.objects.create(id='RIDE-7', user=self.verified, event_type=EventType.CHAIN_UP,
                                 chainup=chainup, geometry=GeometryCollection(chainup.geometry),
                                 approved=True, latest=True, latest_approved=True),
        ]

        public = {event['id']: event for event in self.client.get('/api/events/relevant').json()}
        self.client.force_login(self.verified)
        internal = {event['id']: event for event in self.client.get('/api/events/internal').json()}
        for event in events:
            DriveBC = DriveBCChainupSerializer if event.event_type == EventType.CHAIN_UP \
                else DriveBCEventSerializer

            parsed = []
            for data in (internal[event.id], public[event.id]):
                serializer = DriveBC(data=data)
                assert serializer.is_valid(), (event.id, serializer.errors)
                fields = dict(serializer.validated_data)
                if DriveBC is DriveBCEventSerializer:
                    fields.update(get_ride_event_data(data, serializer.validated_data))
                parsed.append(fields)

            assert parsed[0] == parsed[1], event.id

    def test_internal_needs_an_organization(self):
        for login in self.logins():
            assert self.client.get('/api/events/internal').status_code == 403, login

        self.client.force_login(self.verified)
        events = {(e['id'], e['version']): e for e in self.client.get('/api/events/internal').json()}

        assert set(events) == {('RIDE-1', 0), ('RIDE-1', 1), ('RIDE-2', 0)}
        assert events[('RIDE-1', 1)]['user']['email'] == 'verified@gov.bc.ca'
        assert events[('RIDE-1', 1)]['notes'][0]['text'] == 'internal'

        superuser = get_user_model().objects.create_superuser(username='admin', password='pw')
        self.client.force_login(superuser)
        assert self.client.get('/api/events/internal').status_code == 200

    def test_internal_one_event(self):
        ''' DBC22-8102: the versions of one event, as the whole list gives them '''

        for login in self.logins():
            assert self.client.get('/api/events/internal?id=RIDE-1').status_code == 403, login

        self.client.force_login(self.verified)
        everything = self.client.get('/api/events/internal').json()
        linked = self.client.get('/api/events/internal?id=RIDE-1').json()

        assert sorted(e['version'] for e in linked) == [0, 1]
        assert linked == [e for e in everything if e['id'] == 'RIDE-1']
        assert self.client.get('/api/events/internal?id=RIDE-9').json() == []

        # not relevant: cleared more than a week ago
        Event.objects.filter(id='RIDE-2').update(status='Inactive', last_inactivated='2020-01-01T00:00:00Z')
        assert self.client.get('/api/events/internal?id=RIDE-2').json() == []

    def test_event_list_disabled(self):
        # permissions are checked first, so 403 unless in an organization
        for login in self.logins():
            assert self.client.get('/api/events').status_code == 403, login

        self.client.force_login(self.verified)
        assert self.client.get('/api/events').status_code == 405

    def test_event_details_need_an_organization(self):
        urls = ['/api/events/RIDE-1', '/api/events/RIDE-1/history', '/api/events/RIDE-1/diffs', '/api/rcs']
        for login in self.logins():
            for url in urls:
                assert self.client.get(url).status_code == 403, (login, url)

            response = self.client.post('/api/events/description', {}, content_type='application/json')
            assert response.status_code == 403, login

        self.client.force_login(self.verified)
        for url in urls:
            assert self.client.get(url).status_code == 200, url

    def test_relevant_and_internal_only_for_all_events(self):
        # road conditions and chain-ups don't have their own; read as event ids
        self.client.force_login(get_user_model().objects.create_superuser(username='admin', password='pw'))
        for url in ['/api/rcs/relevant', '/api/rcs/internal',
                    '/api/chainup-events/relevant', '/api/chainup-events/internal']:
            assert self.client.get(url).status_code == 404, url

    def test_chainup_list_for_superusers(self):
        # Events.list is turned off; the Chain-Ups and Map setup pages read this
        for login in self.logins():
            assert self.client.get('/api/chainup-events').status_code == 403, login

        self.client.force_login(self.verified)
        assert self.client.get('/api/chainup-events').status_code == 403

        self.client.force_login(get_user_model().objects.create_superuser(username='admin', password='pw'))
        assert self.client.get('/api/chainup-events').status_code == 200

    def test_session_says_whether_verified(self):
        self.client.force_login(self.unverified)
        assert self.client.get('/session').json()['is_verified'] is False

        self.client.force_login(self.verified)
        assert self.client.get('/session').json()['is_verified'] is True

    def test_closures_still_public(self):
        self.client.logout()
        assert self.client.get('/api/events/closures').status_code == 200


# local .env may enable toolbar; it renders even on json and needs djdt urls
@patch('config.settings.django.SHOW_DEBUG_TOOLBAR', False)
class TestUsersWithoutOrganization(TestCase):
    '''
    DBC22-8073: users not yet in an organization
    '''

    def setUp(self):
        User = get_user_model()

        self.org = Organization.objects.create(name='Org A', contact_name='Pat Contact', contact_id='PCONTACT')
        self.org.service_areas.set([ServiceArea.objects.get(id=8)])  # from the migrations fixture

        self.verified = User.objects.create_user(username='verified', email='verified@gov.bc.ca')
        self.verified.organizations.set([self.org])
        self.unverified = User.objects.create_user(username='unverified', email='new@example.com')

        # RIDE-1: approved, then changed and awaiting approval; RIDE-2: never approved
        Event.objects.create(id='RIDE-1', version=0, user=self.verified, event_type=EventType.INCIDENT,
                             approved=True, latest=False, latest_approved=True, additional='approved')
        Event.objects.create(id='RIDE-1', version=1, user=self.verified, event_type=EventType.INCIDENT,
                             approved=False, latest=True, latest_approved=False, additional='pending')
        Event.objects.create(id='RIDE-2', version=0, user=self.verified, event_type=EventType.INCIDENT,
                             approved=False, latest=True, latest_approved=False)
        Note.objects.create(id='1', event='RIDE-1', text='internal', user=self.verified, latest=True)

    def as_anonymous(self):
        self.client.logout()

    def as_unverified(self):
        self.client.force_login(self.unverified)

    def as_verified(self):
        self.client.force_login(self.verified)

    def assert_forbidden(self, method, url, **kwargs):
        for login in (self.as_anonymous, self.as_unverified):
            login()
            response = getattr(self.client, method)(url, content_type='application/json', **kwargs)
            assert response.status_code == 403, (login.__name__, method, url, response.status_code)

    def test_lists_need_an_organization(self):
        for url in [
            '/api/events/internal',
            '/api/events/RIDE-1/history',
            '/api/events/RIDE-1/diffs',
            '/api/events/pending',
            '/api/notes',
            '/api/rcs',
            '/api/service_areas',
            '/api/service_areas/boundaries',
            '/api/districts',
            '/api/districts/boundaries',
            '/api/segments',
            '/api/routes',
            '/api/traffic-impacts',
            '/api/conditions',
            '/api/landmarks',
            '/api/crossroads',
            '/api/search?term=x',
            '/api/timezone?lat=49&lng=-123',
            '/api/users/email-subscriptions',
        ]:
            self.assert_forbidden('get', url)

        self.assert_forbidden('post', '/api/events/description', data={})
        self.assert_forbidden('post', '/api/traffic-impacts', data={'label': 'x', 'order': 1})
        self.assert_forbidden('post', '/api/conditions', data={'label': 'x'})
        self.assert_forbidden('post', '/api/rcs/clear', data={'eventPks': []})

    def test_verified_user_has_access(self):
        self.as_verified()
        for url in ['/api/events/internal', '/api/service_areas', '/api/segments', '/api/traffic-impacts',
                    '/api/conditions', '/api/events/pending', '/api/notes', '/api/routes']:
            response = self.client.get(url)
            assert response.status_code == 200, (url, response.status_code)

        routes = self.client.get('/api/routes').json()
        assert routes
        assert self.client.get(f"/api/routes/{routes[0]['id']}").json()['id'] == routes[0]['id']

        events = {event['id']: event for event in self.client.get('/api/events/internal').json()
                  if event['latest']}
        assert events['RIDE-1']['user']['email'] == 'verified@gov.bc.ca'
        assert events['RIDE-1']['notes']

    def test_lookup_lists_read_only_for_non_superusers(self):
        self.as_verified()
        response = self.client.post('/api/traffic-impacts', {'label': 'x', 'order': 1},
                                    content_type='application/json')
        assert response.status_code == 403
        response = self.client.post('/api/conditions', {'label': 'x'}, content_type='application/json')
        assert response.status_code == 403

    def test_organizations(self):
        self.as_anonymous()
        assert self.client.get('/api/organizations').status_code == 403

        # unverified users pick an organization to ask to join; names only
        self.as_unverified()
        assert self.client.get('/api/organizations').json() == [{'id': self.org.id, 'name': 'Org A'}]
        response = self.client.post('/api/organizations', {'name': 'Mine'}, content_type='application/json')
        assert response.status_code == 403

        self.as_verified()
        organization = self.client.get('/api/organizations').json()[0]
        assert organization['contact_name'] == 'Pat Contact'

        # staff can edit organizations, so see every field without one
        staff = get_user_model().objects.create_user(username='staff', is_staff=True)
        self.client.force_login(staff)
        organization = self.client.get('/api/organizations').json()[0]
        assert organization['contact_name'] == 'Pat Contact'

    def test_session(self):
        self.as_anonymous()
        assert self.client.get('/session').json()['username'] is None

        self.as_unverified()
        assert self.client.get('/session').json()['is_verified'] is False

        self.as_verified()
        assert self.client.get('/session').json()['is_verified'] is True

        superuser = get_user_model().objects.create_superuser(username='admin', password='pw')
        self.client.force_login(superuser)
        assert self.client.get('/session').json()['is_verified'] is True

    def test_user_without_organization_can_request_one(self):
        self.as_anonymous()
        response = self.client.post('/api/users/request', {'type': 'ADD_TO_ORGANIZATION', 'organization': self.org.id},
                                    content_type='application/json')
        assert response.status_code == 403

        self.as_unverified()
        with patch('apps.users.views.send_access_request_email'):
            response = self.client.post('/api/users/request',
                                        {'type': 'ADD_TO_ORGANIZATION', 'organization': self.org.id},
                                        content_type='application/json')
        assert response.status_code == 201



# local .env may enable toolbar; it renders even on json and needs djdt urls
@patch('config.settings.django.SHOW_DEBUG_TOOLBAR', False)
class TestOrganizationUsers(TestCase):
    ''' DBC22-8073: what a verified, non-superuser may change '''

    def setUp(self):
        User = get_user_model()

        # service areas from the migrations fixture
        self.own_area = ServiceArea.objects.get(id=8)
        self.other_area = ServiceArea.objects.exclude(parent=None).exclude(
            geometry__intersects=self.own_area.geometry).exclude(geometry=None).first()
        self.inside = list(self.own_area.geometry.point_on_surface.coords)
        self.outside = list(self.other_area.geometry.point_on_surface.coords)

        org = Organization.objects.create(name='Org A')
        org.service_areas.set([self.own_area])
        self.user = User.objects.create_user(username='user', email='user@gov.bc.ca')
        self.user.organizations.set([org])
        self.other = User.objects.create_user(username='other', email='other@gov.bc.ca')
        self.other.organizations.set([org])
        self.client.force_login(self.user)

        self.elsewhere = Event.objects.create(
            id='RIDE-9', user=self.other, event_type=EventType.INCIDENT, approved=True, latest=True,
            latest_approved=True, start={'coords': self.outside})

    def test_reference_data_read_only(self):
        area = self.own_area.id
        for method, url in [
            ('post', '/api/service_areas'), ('patch', f'/api/service_areas/{area}'),
            ('delete', f'/api/service_areas/{area}'),
            ('post', '/api/districts'), ('patch', f'/api/districts/{self.own_area.parent_id}'),
            ('post', '/api/segments'), ('post', '/api/routes'),
            ('post', '/api/events/pending'), ('patch', '/api/events/pending/RIDE-9'),
            ('delete', '/api/events/pending/RIDE-9'),
        ]:
            response = getattr(self.client, method)(url, {}, content_type='application/json')
            assert response.status_code == 405, (method, url, response.status_code)

    def test_moving_an_event_into_own_area(self):
        from types import SimpleNamespace
        from apps.events.permissions import EventServiceAreaPermission

        permission = EventServiceAreaPermission()

        def allowed(event, data):
            request = SimpleNamespace(user=self.user, data=data)
            return permission.has_object_permission(request, None, event)

        moved_in = {'location': {'start': {'coords': self.inside}}}
        assert not allowed(self.elsewhere, moved_in)
        assert not allowed(self.elsewhere, {'status': 'Inactive'})

        own = Event(id='RIDE-8', user=self.other, start={'coords': self.inside})
        assert allowed(own, {'status': 'Inactive'})
        assert allowed(own, moved_in)
        assert not allowed(own, {'location': {'start': {'coords': self.outside}}})

        # saved without a location, so it goes by the new one
        unplaced = Event(id='RIDE-7', user=self.other, start={})
        assert allowed(unplaced, moved_in)
        assert not allowed(unplaced, {'location': {'start': {'coords': self.outside}}})

        response = self.client.patch('/api/events/RIDE-9', moved_in, content_type='application/json')
        assert response.status_code == 403

    def test_adding_notes(self):
        # ids after the first are picked as integers
        event = Event.objects.create(id='RIDE-10', user=self.user, event_type=EventType.INCIDENT, approved=True)
        for text in ('first', 'second'):
            response = self.client.post('/api/notes', {'event': event.id, 'text': text},
                                        content_type='application/json')
            assert response.status_code == 201

        assert Note.current.filter(event=event.id).count() == 2

    def test_deleting_notes(self):
        others = Note.objects.create(id='1', event='RIDE-9', text='theirs', user=self.other, latest=True)
        own = Note.objects.create(id='2', event='RIDE-9', text='mine', user=self.user, latest=True)

        assert self.client.delete(f'/api/notes/{others.id}').status_code == 403
        assert Note.current.filter(id=others.id).exists()

        assert self.client.delete(f'/api/notes/{own.id}').status_code == 204
        assert not Note.current.filter(id=own.id).exists()
