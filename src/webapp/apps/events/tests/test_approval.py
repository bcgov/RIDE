from unittest.mock import patch

from django.contrib.auth import get_user_model
from django.contrib.gis.geos import GeometryCollection, Point
from django.test import TestCase

from apps.events.enums import EventType
from apps.events.models import Event
from apps.events.tests.notification_utils import approver_permission
from apps.organizations.models import Organization, ServiceArea

CLOSED = [{'id': 1, 'label': 'Road closed', 'closed': True}]


# local .env may enable toolbar; it renders even on json and needs djdt urls
@patch('config.settings.django.SHOW_DEBUG_TOOLBAR', False)
class TestApproval(TestCase):
    '''
    Changes to events that are published as major or as a closure need an
    approver, however many times they are saved
    '''

    def setUp(self):
        org = Organization.objects.create(name='Org A')
        org.service_areas.set([ServiceArea.objects.get(id=8)])  # from the migrations fixture
        self.submitter, self.approver = (
            get_user_model().objects.create_user(username=name, email=f'{name}@gov.bc.ca')
            for name in ('submitter', 'approver')
        )
        for user in (self.submitter, self.approver):
            user.organizations.set([org])
        self.approver.user_permissions.add(approver_permission())
        self.client.force_login(self.submitter)

    def create(self, **kwargs):
        event = Event(**{
            'id': 'RIDE-1', 'user': self.approver, 'event_type': EventType.INCIDENT, 'approved': True,
            'severity': 'Major', 'start': {'name': 'Highway 97', 'coords': [-123.36, 48.43]},
            'geometry': GeometryCollection(Point(-123.36, 48.43)), 'service_area_id': 8, **kwargs,
        })
        event.save()
        return event

    def save(self, **changes):
        response = self.client.patch('/api/events/RIDE-1', changes, content_type='application/json')
        assert response.status_code == 200, response.content
        return response.json()

    def get_public(self):
        [event] = self.client.get('/api/events/relevant').json()
        return event

    def test_saving_a_request_again(self):
        self.create()
        assert self.save(details={'severity': 'Minor'})['approved'] is False

        again = self.save(details={'severity': 'Minor'}, additional='One more line')
        assert (again['approved'], again['changes_need_approval']) == (False, True)
        assert self.get_public()['details']['severity'] == 'Major'

        self.client.force_login(self.approver)
        assert self.save(details={'severity': 'Minor'})['approved'] is True
        assert self.get_public()['details']['severity'] == 'Minor'

        # published as minor now, so nobody has to approve what follows
        self.client.force_login(self.submitter)
        after = self.save(additional='Another line')
        assert (after['approved'], after['changes_need_approval']) == (True, False)

    def test_removing_a_closure_twice(self):
        self.create(severity='Minor', impacts=CLOSED)
        for text in ('first', 'second'):
            assert self.save(impacts=[], additional=text)['approved'] is False
        assert self.get_public()['impacts'] == CLOSED

    def test_clearing_after_a_request(self):
        self.create()
        self.save(details={'severity': 'Minor'})
        assert self.save(status='Inactive')['approved'] is False
        assert self.get_public()['status'] == 'Active'

    def test_reactivating_as_minor(self):
        self.create(status='Inactive')
        for text in ('first', 'second'):
            assert self.save(status='Active', details={'severity': 'Minor'}, additional=text)['approved'] is False

    def test_requesting_more_for_a_minor_event(self):
        ''' A request that was never approved doesn't guard the event '''
        self.create(severity='Minor')
        assert self.save(details={'severity': 'Major'})['approved'] is False
        assert self.save(additional='More')['approved'] is False  # still major
        assert self.save(details={'severity': 'Minor'})['approved'] is True

    def test_new_event(self):
        self.create(user=self.submitter, approved=False)
        assert self.save(additional='More')['approved'] is False
        event = self.save(details={'severity': 'Minor'})
        assert (event['approved'], event['changes_need_approval']) == (True, False)

    def test_another_events_id(self):
        ''' A request for one event can't add a version to another '''
        self.create()
        self.create(id='RIDE-2', severity='Minor', user=self.submitter)
        response = self.client.patch('/api/events/RIDE-2', {'id': 'RIDE-1', 'additional': 'x'},
                                     content_type='application/json')
        assert (response.status_code, response.json()['id']) == (200, 'RIDE-2')

        response = self.client.post('/api/events', {
            'id': 'RIDE-1', 'type': 'Incident', 'status': 'Active', 'details': {'severity': 'Minor', 'situation': 105},
            'location': {'start': {'name': 'Highway 97', 'coords': [-123.36, 48.43]}}, 'impacts': [], 'notes': [],
            'geometry': {'type': 'GeometryCollection',
                         'geometries': [{'type': 'Point', 'coordinates': [-123.36, 48.43]}]},
            'timing': {'nextUpdate': '2050-01-01T00:00:00Z', 'schedules': []}, 'delays': {'amount': 0, 'unit': 'minutes'},
        }, content_type='application/json')
        assert response.status_code == 201, response.content
        assert response.json()['id'] not in ('RIDE-1', 'RIDE-2')
        assert Event.objects.filter(id='RIDE-1').count() == 1

    def test_changes_need_approval(self):
        self.create()
        self.create(id='RIDE-2', severity='Minor', impacts=CLOSED)
        self.create(id='RIDE-3', severity='Minor')
        self.create(id='RIDE-4', approved=False)
        events = {event['id']: event for event in self.client.get('/api/events/internal').json()}
        assert {eid: event['changes_need_approval'] for eid, event in events.items()} == {
            'RIDE-1': True, 'RIDE-2': True, 'RIDE-3': False, 'RIDE-4': False,
        }
        assert 'changes_need_approval' not in self.get_public_ids()['RIDE-1']

    def get_public_ids(self):
        return {event['id']: event for event in self.client.get('/api/events/relevant').json()}
