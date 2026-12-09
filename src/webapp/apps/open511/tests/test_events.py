from datetime import datetime, timezone
from unittest.mock import patch

from django.db import connection
from django.test import TestCase
from django.test.utils import CaptureQueriesContext

from apps.events.enums import EventType

from .helpers import (
    INCIDENT,
    LIVE_EVENT_JSON,
    PLANNED_EVENT,
    closed_impact,
    events_by_id,
    ids,
    line_geometry,
    make_event,
    open_impact,
)

EVENTS_URL = '/api/open511/events'


# local .env may enable the toolbar; it renders even on json and needs djdt urls
@patch('config.settings.django.SHOW_DEBUG_TOOLBAR', False)
class TestEventShape(TestCase):
    def test_event_matches_the_live_api(self):
        event = make_event(
            event_type=PLANNED_EVENT,
            severity='Major',
            direction='Northbound',
            delay_amount=20,
            delay_unit='minutes',
            impacts=[{'id': closed_impact().id, 'label': 'Closed'}],
            start_time=datetime(2026, 11, 6, 15, 0, tzinfo=timezone.utc),
            end_time=datetime(2026, 12, 11, 21, 0, tzinfo=timezone.utc),
            start={'name': 'Hwy 97', 'coords': [-122.14, 52.13], 'ROAD_NAME_FULL': 'Cariboo Highway'},
        )

        response = self.client.get(EVENTS_URL)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response['Content-Type'], 'application/json')

        data = response.json()
        self.assertEqual(list(data), list(LIVE_EVENT_JSON))
        self.assertEqual(data['meta'], {'url': '/api/open511/events', 'up_url': '', 'version': 'v1'})
        self.assertEqual(data['pagination'], {'offset': '0'})

        served = data['events'][0]
        self.assertEqual(list(served), list(LIVE_EVENT_JSON['events'][0]))
        self.assertEqual(served['id'], f'drivebc.ca/{event.id}')
        self.assertEqual(served['url'], f'http://testserver/api/open511/events/drivebc.ca/{event.id}')
        self.assertEqual(served['jurisdiction_url'], 'http://testserver/api/open511/jurisdiction')
        self.assertEqual(served['headline'], 'CONSTRUCTION')
        self.assertEqual(served['event_type'], 'CONSTRUCTION')
        self.assertEqual(served['event_subtypes'], ['PLANNED_EVENT'])
        self.assertEqual(served['severity'], 'MAJOR')
        self.assertEqual(served['status'], 'ACTIVE')
        self.assertEqual(served['created'], '2026-07-14T14:44:12-07:00')
        self.assertEqual(served['schedule'], {'intervals': ['2026-11-06T15:00/2026-12-11T21:00']})
        self.assertEqual(served['+linear_reference_km'], 0)

        event.refresh_from_db()
        self.assertTrue(event.ivr)
        self.assertEqual(served['description'], event.ivr)
        self.assertEqual(served['+ivr_message'], event.ivr)

        self.assertEqual(served['geography'], {'type': 'Point', 'coordinates': [-122.14, 52.13]})
        self.assertEqual(served['roads'], [{
            'name': 'Highway 97',
            'from': 'Cariboo Highway',
            'direction': 'N',
            'state': 'CLOSED',
            '+delay': '20 minutes',
        }])
        self.assertEqual(served['areas'], [{
            'url': 'http://www.geonames.org/8630134',
            'name': 'Cariboo District',
            'id': 'drivebc.ca/7',
        }])

    def test_defaults(self):
        make_event(
            impacts=[{'id': open_impact().id}],
            start={'name': 'Some Forest Service Road', 'coords': [-122.14, 52.13]},
            geometry=line_geometry((-122.14, 52.13), (-122.10, 52.20)),
            service_area=None,
            direction=None,
            severity=None,
        )

        served = self.client.get(EVENTS_URL).json()['events'][0]
        self.assertEqual(served['severity'], 'MINOR')
        self.assertEqual(served['event_type'], 'INCIDENT')
        self.assertEqual(served['event_subtypes'], ['HAZARD'])
        self.assertEqual(served['geography'], {
            'type': 'LineString',
            'coordinates': [[-122.14, 52.13], [-122.1, 52.2]],
        })
        self.assertEqual(served['roads'], [{
            'name': 'Other Roads',
            'from': 'Other Roads',
            'direction': 'BOTH',
            'state': 'ALL_LANES_OPEN',
        }])
        # The live API listed one blank area for events without one
        self.assertEqual(served['areas'], [{'url': '', 'name': '', 'id': 'drivebc.ca/'}])
        # Open ended, starting when created
        self.assertEqual(served['schedule'], {'intervals': ['2026-07-14T21:44/']})

    def test_only_first_subtype_is_served(self):
        # A planned road maintenance event gets two subtypes in the push payload
        make_event(event_type=PLANNED_EVENT, situation=self.maintenance_situation())

        served = self.client.get(EVENTS_URL).json()['events'][0]
        self.assertEqual(served['event_subtypes'], ['ROAD_MAINTENANCE'])

    def maintenance_situation(self):
        from apps.open511.filters import SITUATION_SUBTYPES
        return next(s for s, subtype in SITUATION_SUBTYPES.items() if subtype == 'ROAD_MAINTENANCE')


@patch('config.settings.django.SHOW_DEBUG_TOOLBAR', False)
class TestPublishedEvents(TestCase):
    def test_only_latest_approved_versions_of_published_events(self):
        published = make_event()
        make_event(approved=False)  # pending approval
        make_event(event_type=EventType.CHAIN_UP)
        make_event(deleted=True)

        # A pending edit of a published event leaves the published version served
        make_event(id=published.id, severity='Major', approved=False)

        response = self.client.get(EVENTS_URL)
        self.assertEqual(ids(response), {published.id})
        self.assertEqual(response.json()['events'][0]['severity'], 'MINOR')

        # Approving a new version serves it instead
        make_event(id=published.id, severity='Major')
        response = self.client.get(EVENTS_URL)
        self.assertEqual(ids(response), {published.id})
        self.assertEqual(response.json()['events'][0]['severity'], 'MAJOR')

    def test_status(self):
        active = make_event()
        archived = make_event(status='Inactive')

        self.assertEqual(ids(self.client.get(EVENTS_URL)), {active.id})
        self.assertEqual(ids(self.client.get(EVENTS_URL, {'status': 'ACTIVE'})), {active.id})
        self.assertEqual(ids(self.client.get(EVENTS_URL, {'status': 'ARCHIVED'})), {archived.id})
        self.assertEqual(ids(self.client.get(EVENTS_URL, {'status': 'ALL'})), {active.id, archived.id})

        served = events_by_id(self.client.get(EVENTS_URL, {'status': 'ARCHIVED'}))
        self.assertEqual(served[f'drivebc.ca/{archived.id}']['status'], 'ARCHIVED')

        response = self.client.get(EVENTS_URL, {'status': 'active'})
        self.assertEqual(response.status_code, 400)
        self.assertEqual(response.json(), {
            'error': "Invalid parameter value: 'status' value must be one of the pre-defined types.",
            'error_code': 1005,
        })


@patch('config.settings.django.SHOW_DEBUG_TOOLBAR', False)
class TestPagination(TestCase):
    def setUp(self):
        self.events = [make_event(created=datetime(2026, 1, 1, i, tzinfo=timezone.utc)) for i in range(7)]

    def page(self, **params):
        return self.client.get(EVENTS_URL, params).json()

    def test_pages(self):
        first = self.page(limit=3)
        self.assertEqual([e['id'] for e in first['events']],
                         [f'drivebc.ca/{e.id}' for e in self.events[:3]])
        self.assertEqual(first['pagination'], {
            'offset': '0',
            'next_url': '/api/open511/events?offset=3&limit=3',
        })

        middle = self.page(limit=3, offset=3, severity='MINOR')
        self.assertEqual(len(middle['events']), 3)
        self.assertEqual(middle['pagination'], {
            'offset': '3',
            'previous_url': '/api/open511/events?severity=MINOR&offset=0&limit=3',
            'next_url': '/api/open511/events?severity=MINOR&offset=6&limit=3',
        })

        last = self.page(limit=3, offset=6)
        self.assertEqual(len(last['events']), 1)
        self.assertEqual(last['pagination'], {
            'offset': '6',
            'previous_url': '/api/open511/events?offset=3&limit=3',
        })

        self.assertEqual(self.page(offset=50)['events'], [])

    def test_default_and_maximum_limit(self):
        for i in range(44):
            make_event(created=datetime(2026, 2, 1, tzinfo=timezone.utc))

        data = self.page()
        self.assertEqual(len(data['events']), 50)
        self.assertEqual(data['pagination']['next_url'], '/api/open511/events?offset=50&limit=50')

        self.assertEqual(len(self.page(limit=500)['events']), 51)

        response = self.client.get(EVENTS_URL, {'limit': 501})
        self.assertEqual(response.status_code, 400)
        self.assertEqual(response.json()['error_code'], 1005)

    def test_invalid_values(self):
        for params, code in [
            ({'limit': 'abc'}, 1003),
            ({'offset': '1.5'}, 1003),
            ({'limit': '-1'}, 1005),
            ({'offset': '-1'}, 1005),
        ]:
            response = self.client.get(EVENTS_URL, params)
            self.assertEqual(response.status_code, 400, params)
            self.assertEqual(response.json()['error_code'], code, params)


@patch('config.settings.django.SHOW_DEBUG_TOOLBAR', False)
class TestEventDetail(TestCase):
    def test_event(self):
        event = make_event(status='Inactive')

        response = self.client.get(f'{EVENTS_URL}/drivebc.ca/{event.id}')
        self.assertEqual(response.status_code, 200)

        data = response.json()
        self.assertEqual([e['id'] for e in data['events']], [f'drivebc.ca/{event.id}'])
        self.assertEqual(data['events'][0]['status'], 'ARCHIVED')
        self.assertEqual(data['pagination'], {'offset': '0'})
        self.assertEqual(data['meta'], {
            'url': f'/api/open511/events/drivebc.ca/{event.id}',
            'up_url': '/api/open511/events',
            'version': 'v1',
        })

    def test_not_found(self):
        event = make_event()
        pending = make_event(approved=False)
        chain_up = make_event(event_type=EventType.CHAIN_UP)

        for url in [
            f'{EVENTS_URL}/drivebc.ca/RIDE-1',
            f'{EVENTS_URL}/other.ca/{event.id}',
            f'{EVENTS_URL}/drivebc.ca/{pending.id}',
            f'{EVENTS_URL}/drivebc.ca/{chain_up.id}',
        ]:
            response = self.client.get(url)
            self.assertEqual(response.status_code, 404, url)
            self.assertEqual(response.json()['error_code'], 1008, url)


@patch('config.settings.django.SHOW_DEBUG_TOOLBAR', False)
class TestAccess(TestCase):
    def test_public_with_open_cors(self):
        make_event()

        response = self.client.get(EVENTS_URL, HTTP_ORIGIN='https://example.com')
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response['Access-Control-Allow-Origin'], '*')
        self.assertEqual(response['Access-Control-Allow-Methods'], 'GET, OPTIONS')

    def test_read_only(self):
        self.assertEqual(self.client.post(EVENTS_URL, {}).status_code, 405)
        self.assertEqual(self.client.delete(EVENTS_URL).status_code, 405)

    def test_queries_do_not_grow_with_events(self):
        make_event(event_type=INCIDENT, impacts=[{'id': closed_impact().id}])
        make_event(event_type=EventType.ROAD_CONDITION)
        with CaptureQueriesContext(connection) as few:
            self.client.get(EVENTS_URL)

        for _ in range(5):
            make_event(event_type=PLANNED_EVENT, impacts=[{'id': open_impact().id}])
        with CaptureQueriesContext(connection) as many:
            response = self.client.get(EVENTS_URL)

        self.assertEqual(len(response.json()['events']), 7)
        self.assertEqual(len(few), len(many))
