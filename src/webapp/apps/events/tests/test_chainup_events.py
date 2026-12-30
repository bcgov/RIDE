from unittest.mock import patch

from django.contrib.auth import get_user_model
from django.test import TestCase

from apps.events.enums import EventType
from apps.events.models import Event
from apps.segments.models import ChainUp


# local .env may enable toolbar; it renders even on json and needs djdt urls
@patch('config.settings.django.SHOW_DEBUG_TOOLBAR', False)
class TestChainUpSwitch(TestCase):
    def setUp(self):
        self.client.force_login(get_user_model().objects.create_superuser(username='admin', password='pw'))
        self.chainup = ChainUp.current.first()  # loaded by the migrations' fixtures

    def switch(self, **data):
        event = {
            'details': {'direction': 'Both directions', 'severity': 'Minor', 'situation': 0},
            'timing': {'schedules': []}, 'delays': {'amount': 0, 'unit': 'minutes'}, 'from_bulk': True,
        }
        return self.client.post(
            '/api/chainup-events/toggle',
            {'chainupPks': [str(self.chainup.uuid)], 'eventData': event, **data},
            content_type='application/json',
        )

    def get_versions(self):
        return Event.objects.filter(event_type=EventType.CHAIN_UP, chainup=self.chainup).count()

    def test_on_and_off(self):
        response = self.switch(active=True).json()
        assert [event['status'] for event in response['data']] == ['Active']
        assert response['unchanged'] == []

        response = self.switch(active=False).json()
        assert [event['status'] for event in response['data']] == ['Inactive']

    def test_already_on(self):
        """ Turning on a chain-up that someone else just turned on leaves it on """
        saved = self.switch(active=True).json()['data'][0]
        versions = self.get_versions()

        response = self.switch(active=True)
        assert response.status_code == 202
        assert response.json()['data'] == []
        assert [(event['id'], event['status']) for event in response.json()['unchanged']] == [(saved['id'], 'Active')]
        assert self.get_versions() == versions

    def test_already_off(self):
        self.switch(active=True)
        self.switch(active=False)
        versions = self.get_versions()

        response = self.switch(active=False).json()
        assert response['data'] == []
        assert [event['status'] for event in response['unchanged']] == ['Inactive']
        assert self.get_versions() == versions

    def test_edited_since(self):
        """ A page from before an edit still finds the event, which moved to the new version """
        old_uuid = self.chainup.uuid
        self.chainup.description = 'Edited'
        self.chainup.save()  # as an edit in Map settings
        new = ChainUp.current.get(id=self.chainup.id)
        assert new.uuid != old_uuid

        self.chainup = new
        saved = self.switch(active=True).json()['data'][0]

        response = self.switch(active=True, chainupPks=[str(old_uuid)]).json()
        assert response['data'] == []
        assert [(event['id'], event['chainup']) for event in response['unchanged']] == [(saved['id'], str(new.uuid))]
        assert Event.current.filter(chainup__id=new.id, status='Active').count() == 1

    def test_never_on(self):
        response = self.switch(active=False).json()
        assert (response['data'], response['unchanged']) == ([], [])
        assert self.get_versions() == 0

    def test_without_active(self):
        """ Pages loaded before it was sent still switch to the other status """
        assert self.switch().json()['data'][0]['status'] == 'Active'
        assert self.switch().json()['data'][0]['status'] == 'Inactive'

    def test_other_values_refused(self):
        assert self.switch(active='Paused').status_code == 400
        assert self.get_versions() == 0
