from unittest.mock import patch

from django.contrib.auth import get_user_model
from django.contrib.gis.geos import GeometryCollection, Point
from django.db import connection
from django.test import TestCase
from django.test.utils import CaptureQueriesContext

from apps.events.enums import EventType
from apps.events.models import Event


# local .env may enable toolbar; it renders even on json and needs djdt urls
@patch('config.settings.django.SHOW_DEBUG_TOOLBAR', False)
class TestClosures(TestCase):
    def setUp(self):
        self.user = get_user_model().objects.create_user(username='user')

    def create_event(self, event_id, closed, tlids):
        return Event.objects.create(
            id=event_id, user=self.user, event_type=EventType.INCIDENT, approved=True, tlids=tlids,
            impacts=[{'id': 1, 'closed': closed}], geometry=GeometryCollection(Point(-123.1, 49.3), srid=4326),
        )

    def test_closed_segments_without_loading_geometry(self):
        self.create_event('RIDE-1', True, [11, 12])
        self.create_event('RIDE-2', True, [12])
        self.create_event('RIDE-3', False, [13])

        with CaptureQueriesContext(connection) as queries:
            response = self.client.get('/api/events/closures')

        assert response.status_code == 200, response.content
        closures = {c['NETWORK_SEGMENT_ID']: sorted(c['EVENTS']) for c in response.json()}
        assert closures == {
            11: ['http://testserver/api/events/RIDE-1'],
            12: ['http://testserver/api/events/RIDE-1', 'http://testserver/api/events/RIDE-2'],
        }
        # DBC22-8066: only ids and tlids are read
        assert not any('"events_event"."geometry"' in query['sql'] for query in queries)

    def test_closure_without_tlids(self):
        self.create_event('RIDE-1', True, None)

        response = self.client.get('/api/events/closures')

        assert response.status_code == 200, response.content
        assert response.json() == []
