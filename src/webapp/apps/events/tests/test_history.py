import re
from datetime import datetime, timezone
from unittest.mock import patch

from django.contrib.auth import get_user_model
from django.test import TestCase

from apps.events.enums import EventType, Situation
from apps.events.models import Event


# local .env may enable toolbar; it renders even on json and needs djdt urls
@patch('config.settings.django.SHOW_DEBUG_TOOLBAR', False)
class TestHistory(TestCase):
    def setUp(self):
        user = get_user_model().objects.create_superuser(username='admin', password='pw')
        self.client.force_login(user)
        self.event = Event(id='RIDE-1', user=user, event_type=EventType.INCIDENT, severity='Minor',
                           situation=Situation.MUDSLIDE, approved=True)

    def test_ivr_has_the_time_of_its_version(self):
        for version, hour in enumerate([17, 19, 21]):
            self.event.additional = f'Version {version}'
            with patch('django.utils.timezone.now', return_value=datetime(2026, 1, 5, hour, 30, tzinfo=timezone.utc)):
                self.event.save()

        history = self.client.get('/api/events/RIDE-1/history').json()
        times = {item['version']: re.search('Last update: (.*?) PST', item['ivr'])[1] for item in history}
        assert times == {
            0: 'January 5th, 2026 at 9:30am',
            1: 'January 5th, 2026 at 11:30am',
            2: 'January 5th, 2026 at 1:30pm',
        }
