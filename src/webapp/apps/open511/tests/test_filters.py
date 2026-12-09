from datetime import datetime, timezone
from unittest.mock import patch

from django.test import TestCase

from apps.events.enums import EventType
from apps.events.models import Event
from apps.open511.constants import AREAS, EVENT_SUBTYPES, EVENT_TYPES, SEVERITIES
from apps.open511.filters import SITUATION_SUBTYPES

from .helpers import (
    INCIDENT,
    PLANNED_EVENT,
    district_area,
    ids,
    line_geometry,
    make_event,
    point_geometry,
)

EVENTS_URL = '/api/open511/events'

LIONS_GATE = (-123.138925, 49.315059)
KAMLOOPS = (-120.3273, 50.6745)
PRINCE_GEORGE = (-122.7497, 53.9171)


def utc(*args):
    return datetime(*args, tzinfo=timezone.utc)


@patch('config.settings.django.SHOW_DEBUG_TOOLBAR', False)
class TestFiltersMatchServedValues(TestCase):
    '''
    Filters reverse the mappings the serializer applies, so for every value a
    filter must return exactly the events served with that value.
    '''

    @classmethod
    def setUpTestData(cls):
        situations = sorted(set(SITUATION_SUBTYPES))
        # one of each situation per event type, plus situations in no group
        for event_type in (PLANNED_EVENT, INCIDENT, EventType.ROAD_CONDITION):
            for situation in situations + [0, 1]:
                make_event(event_type=event_type, situation=situation)

        for severity in ('Minor', 'Major', 'Closure', None):
            make_event(severity=severity)

        for number, name, _ in AREAS:
            area = district_area(name.removesuffix(' District'))
            make_event(service_area=area)
            make_event(service_area=area.parent)  # the district itself

        make_event(service_area=None)

        for start in (
            {'name': 'Hwy 1', 'coords': list(KAMLOOPS)},
            {'name': 'Trans-Canada Highway', 'ROAD_NAME_ALIAS1': 'Highway 1', 'coords': list(KAMLOOPS)},
            {'name': 'Highway 1A', 'coords': list(KAMLOOPS)},
            {'name': 'Lac Le Jeune Road', 'coords': list(KAMLOOPS)},
        ):
            make_event(start=start)

    def served(self):
        response = self.client.get(EVENTS_URL, {'limit': 500})
        self.assertNotIn('next_url', response.json()['pagination'])
        return response.json()['events']

    def assert_filter(self, param, value, served_value):
        expected = {e['id'].split('/', 1)[1] for e in self.served() if served_value(e) == value}
        response = self.client.get(EVENTS_URL, {param: value, 'limit': 500})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(ids(response), expected, f'{param}={value}')

    def test_event_subtype(self):
        for subtype in EVENT_SUBTYPES:
            self.assert_filter('event_subtype', subtype, lambda e: e['event_subtypes'][0])

    def test_event_type(self):
        for event_type in EVENT_TYPES:
            self.assert_filter('event_type', event_type, lambda e: e['event_type'])

    def test_severity(self):
        for severity in SEVERITIES:
            self.assert_filter('severity', severity, lambda e: e['severity'])

    def test_area_id(self):
        for number, _, _ in AREAS:
            self.assert_filter('area_id', f'drivebc.ca/{number}', lambda e: e['areas'][0]['id'])

        self.assertEqual(ids(self.client.get(EVENTS_URL, {'area_id': 'drivebc.ca/12'})), set())

    def test_road_name(self):
        for name in ('Highway 1', 'Highway 1A', 'Highway 97', 'Other Roads'):
            self.assert_filter('road_name', name, lambda e: e['roads'][0]['name'])

        self.assertEqual(len(ids(self.client.get(EVENTS_URL, {'road_name': 'Highway 1'}))), 2)
        # Ignores case
        self.assertEqual(len(ids(self.client.get(EVENTS_URL, {'road_name': 'highway 1'}))), 2)

    def test_road_name_pages(self):
        everything = ids(self.client.get(EVENTS_URL, {'road_name': 'Highway 97', 'limit': 500}))
        first = self.client.get(EVENTS_URL, {'road_name': 'Highway 97', 'limit': 10}).json()
        self.assertEqual(len(first['events']), 10)
        self.assertIn('road_name=Highway+97', first['pagination']['next_url'])

        rest = self.client.get(EVENTS_URL, {'road_name': 'Highway 97', 'limit': 500, 'offset': 10})
        self.assertEqual({e['id'].split('/', 1)[1] for e in first['events']} | ids(rest), everything)

    def test_invalid_values(self):
        for param in ('event_subtype', 'event_type', 'severity'):
            response = self.client.get(EVENTS_URL, {param: 'NOT_A_VALUE'})
            self.assertEqual(response.status_code, 400)
            self.assertEqual(response.json(), {
                'error': f"Invalid parameter value: '{param}' value must be one of the pre-defined types.",
                'error_code': 1005,
            })

    def test_jurisdiction(self):
        everything = ids(self.client.get(EVENTS_URL, {'limit': 500}))
        self.assertEqual(ids(self.client.get(EVENTS_URL, {'jurisdiction': 'drivebc.ca', 'limit': 500})), everything)
        self.assertEqual(ids(self.client.get(EVENTS_URL, {'jurisdiction': 'other.ca'})), set())


@patch('config.settings.django.SHOW_DEBUG_TOOLBAR', False)
class TestTimeFilters(TestCase):
    def setUp(self):
        self.old = make_event(created=utc(2025, 1, 1))
        self.new = make_event(created=utc(2026, 6, 1))

    def get(self, **params):
        return self.client.get(EVENTS_URL, params)

    def test_created(self):
        self.assertEqual(ids(self.get(created='>2026-01-01T00:00:00Z')), {self.new.id})
        self.assertEqual(ids(self.get(created='<2026-01-01T00:00:00Z')), {self.old.id})
        self.assertEqual(ids(self.get(created='2026-01-01')), {self.new.id})
        self.assertEqual(ids(self.get(created='>=2026-06-01T00:00:00Z')), {self.new.id})
        self.assertEqual(ids(self.get(created='<=2025-01-01T00:00:00Z')), {self.old.id})
        self.assertEqual(ids(self.get(created='>2025-12-31T16:00:00-08:00')), {self.new.id})
        # An unencoded + in a query string arrives as a space: 2026-05-31T23:30Z
        self.assertEqual(ids(self.get(created='>2026-06-01T07:30:00 08:00')), {self.new.id})
        # Without an offset, times are in the jurisdiction's timezone
        self.assertEqual(ids(self.get(created='<2024-12-31T16:30:00')), {self.old.id})

    def test_updated(self):
        Event.objects.filter(uuid=self.old.uuid).update(last_updated=utc(2025, 1, 2))

        self.assertEqual(ids(self.get(updated='<2026-01-01T00:00:00Z')), {self.old.id})
        self.assertEqual(ids(self.get(updated='>2026-01-01T00:00:00Z')), {self.new.id})

    def test_invalid(self):
        for params in ({'created': 'yesterday'}, {'updated': '<2026-13-01'}):
            response = self.client.get(EVENTS_URL, params)
            self.assertEqual(response.status_code, 400)
            self.assertEqual(response.json()['error_code'], 1003)

    def test_in_effect_on(self):
        Event.objects.all().delete()
        ongoing = make_event(start_time=utc(2026, 1, 1))
        unstarted_ongoing = make_event(start_time=None, created=utc(2026, 3, 1))
        finished = make_event(start_time=utc(2026, 1, 1), end_time=utc(2026, 1, 31))
        upcoming = make_event(start_time=utc(2026, 6, 1), end_time=utc(2026, 6, 30))

        def in_effect(value):
            return ids(self.get(in_effect_on=value))

        self.assertEqual(in_effect('2026-01-15T00:00,2026-01-20T00:00'), {ongoing.id, finished.id})
        self.assertEqual(in_effect('2026-02-01T00:00,2026-03-31T23:59'), {ongoing.id, unstarted_ongoing.id})
        self.assertEqual(in_effect('2026-06-15T00:00'), {ongoing.id, unstarted_ongoing.id, upcoming.id})
        self.assertEqual(in_effect('2025-01-01T00:00,2025-12-01T00:00'), set())
        # Times without an offset are in the jurisdiction's timezone: 2026-01-01T00:00Z is still 2025 there
        self.assertEqual(in_effect('2025-12-31T12:00,2025-12-31T23:59'), {ongoing.id, finished.id})

        for value in ('2026-02-01T00:00,2026-01-01T00:00', 'soon', '2026-01-01,2026-01-02,2026-01-03'):
            response = self.get(in_effect_on=value)
            self.assertEqual(response.status_code, 400, value)


@patch('config.settings.django.SHOW_DEBUG_TOOLBAR', False)
class TestSpatialFilters(TestCase):
    def setUp(self):
        self.vancouver = make_event(coords=LIONS_GATE, geometry=point_geometry(*LIONS_GATE))
        self.kamloops = make_event(
            coords=KAMLOOPS,
            geometry=line_geometry(KAMLOOPS, (KAMLOOPS[0] + 0.2, KAMLOOPS[1])),
        )
        self.prince_george = make_event(coords=PRINCE_GEORGE, geometry=point_geometry(*PRINCE_GEORGE))

    def get(self, **params):
        return self.client.get(EVENTS_URL, params)

    def test_bbox(self):
        self.assertEqual(ids(self.get(bbox='-123.45,48.99,-122.45,49.49')), {self.vancouver.id})
        # Catches a line crossing into the box
        self.assertEqual(ids(self.get(bbox='-120.2,50.6,-119.0,50.8')), {self.kamloops.id})
        self.assertEqual(len(ids(self.get(bbox='-140,48,-114,60.1'))), 3)

        for value in ('1,2,3', 'a,b,c,d', '-122,49,-123,50'):
            response = self.get(bbox=value)
            self.assertEqual(response.status_code, 400, value)

    def test_geography_and_tolerance(self):
        # About 2.3 km from the Lions Gate Bridge
        near = 'POINT(49.3355 -123.1389)'
        self.assertEqual(ids(self.get(geography=near, tolerance=3000)), {self.vancouver.id})
        self.assertEqual(ids(self.get(geography=near, tolerance=1000)), set())

        # Longitude first is accepted too
        self.assertEqual(ids(self.get(geography='POINT(-123.1389 49.3355)', tolerance=3000)), {self.vancouver.id})

        # Tolerance is capped at 10 km: Kamloops is ~250 km from Vancouver
        self.assertEqual(ids(self.get(geography=near, tolerance=500000)), {self.vancouver.id})

    def test_geography_errors(self):
        for params in (
            {'geography': 'POINT(49.3 -123.1)'},
            {'tolerance': '1000'},
            {'geography': 'LINESTRING(49 -123, 50 -122)', 'tolerance': '1000'},
            {'geography': 'nowhere', 'tolerance': '1000'},
            {'geography': 'POINT(49.3 -123.1)', 'tolerance': 'far'},
            {'geography': 'POINT(49.3 -123.1)', 'tolerance': '-5'},
        ):
            response = self.client.get(EVENTS_URL, params)
            self.assertEqual(response.status_code, 400, params)
            self.assertIn(response.json()['error_code'], (1003, 1005), params)
