from unittest.mock import patch

from django.contrib.auth import get_user_model
from django.test import TestCase

from apps.events.enums import EventType
from apps.events.models import Event


# local .env may enable toolbar; it renders even on json and needs djdt urls
@patch('config.settings.django.SHOW_DEBUG_TOOLBAR', False)
class TestLink(TestCase):
    def setUp(self):
        user = get_user_model().objects.create_superuser(username='admin', password='pw')
        self.client.force_login(user)
        Event.objects.create(id='RIDE-1', user=user, event_type=EventType.INCIDENT,
                             severity='Minor', approved=True)

    def save(self, url):
        return self.client.patch('/api/events/RIDE-1', {'external': {'url': url}}, content_type='application/json')

    def test_length(self):
        link = 'https://www.drivebc.ca/'.ljust(200, 'a')
        assert self.save(link).json()['external']['url'] == link

        response = self.save(link + 'a')
        assert (response.status_code, response.json()) == (400, {'link': ['Must be 200 characters or fewer']})

    def test_not_a_link(self):
        for link in ('https://foo', 'https://www.drivebc.ca/a b'):
            response = self.save(link)
            assert (response.status_code, list(response.json())) == (400, ['link']), link
