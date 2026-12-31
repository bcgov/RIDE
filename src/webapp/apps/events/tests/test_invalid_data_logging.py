from unittest.mock import patch

from django.test import TestCase

from apps.events import tasks
from apps.events.models import Event
from apps.segments.models import ChainUp, Segment
from apps.shared.tests.utils import capture, events
from apps.users.models import RIDEUser

from .notification_utils import NotificationTestCase


TYPED = 'Jane Doe jane.doe@example.com'
INVALID = {'delays': {'amount': TYPED}, 'external': {'url': TYPED}}


class TestBulkValidationLogging(TestCase):
    '''
    Rows a bulk update skips are logged with the fields that failed and their
    error codes.  DRF's messages can quote what was submitted
    '''

    def setUp(self):
        self.client.force_login(RIDEUser.objects.create_superuser(username='admin', password='pw'))

    def post(self, url, data):
        with capture() as logs:
            response = self.client.post(url, data, content_type='application/json')
        assert response.status_code == 202, response.content
        assert response.json()['data'] == []
        for text in ('Jane', 'jane.doe', 'integer is required', 'valid URL'):
            assert text not in str(logs)
        return logs

    def check(self, line):
        assert line['log_level'] == 'warning'
        assert line['invalid_fields']['delay_amount'] == ['invalid']
        assert line['invalid_fields']['link'] == ['invalid']
        assert 'errors' not in line

    def test_road_conditions(self):
        segment = Segment.current.first()
        logs = self.post('/api/rcs/bulk_update', {
            'segPks': [str(segment.uuid)], 'eventData': INVALID,
        })

        (line,) = events(logs, 'bulk_rc_invalid')
        assert line['segment'] == str(segment.uuid)
        self.check(line)

    def test_chainups(self):
        chainup = ChainUp.current.first()
        logs = self.post('/api/chainup-events/toggle', {
            'chainupPks': [str(chainup.uuid)], 'eventData': INVALID,
        })

        (line,) = events(logs, 'bulk_chainup_invalid')
        assert line['chainup'] == str(chainup.uuid)
        self.check(line)
        assert not Event.objects.filter(chainup=chainup).exists()


class TestNotificationValidationLogging(NotificationTestCase):
    def test_codes_only(self):
        event = self.make_event()
        location = {'start_point_linear_reference': TYPED, 'route_at': None}

        with patch('apps.events.serializers.get_drivebc_location_fields', return_value=location), \
                capture() as logs:
            assert tasks.get_notification_event(event) is None

        (line,) = events(logs, 'notification_data_invalid')
        assert (line['log_level'], line['event_id'], line['version']) == ('warning', event.id, event.version)
        assert line['invalid_fields']['route_at'] == ['null']
        assert 'errors' not in line
        assert 'Jane' not in str(logs)
