from datetime import datetime, timezone
from unittest.mock import patch

from django.contrib.gis.geos import Point
from django.db import connection
from django.test import TestCase
from django.test.utils import CaptureQueriesContext

from apps.events.enums import EventType
from apps.events.models import Event
from apps.events.open511 import get_road_name
from apps.segments.models import Route, Segment
from apps.open511.constants import AREAS, EVENT_SUBTYPES, EVENT_TYPES, SEVERITIES
from apps.open511.filters import NO_SUBTYPE_SITUATIONS, SITUATION_SUBTYPES, served_road_name
from apps.open511.views import published_events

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


def first_subtype(event):
    ''' The one subtype an event is served with, or None for the ferry situations served with none '''
    return event['event_subtypes'][0] if event['event_subtypes'] else None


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
        # and the ferry situations served with no subtype
        for event_type in (PLANNED_EVENT, INCIDENT, EventType.ROAD_CONDITION):
            for situation in situations + [0, 1] + NO_SUBTYPE_SITUATIONS:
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
            self.assert_filter('event_subtype', subtype, first_subtype)

    def test_events_without_a_subtype_match_no_subtype(self):
        without = {e['id'].split('/', 1)[1] for e in self.served() if not e['event_subtypes']}
        self.assertEqual(len(without), 3 * len(NO_SUBTYPE_SITUATIONS))

        response = self.client.get(EVENTS_URL, {'event_subtype': ','.join(EVENT_SUBTYPES), 'limit': 500})
        self.assertEqual(response.status_code, 200)
        self.assertFalse(without & ids(response))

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

        for value in ('Kamloops', 'drivebc.ca/\u0663'):
            response = self.client.get(EVENTS_URL, {'area_id': value})
            self.assertEqual(response.status_code, 400, value)
            self.assertEqual(response.json()['error_code'], 1003, value)

    def test_lists(self):
        ''' Comma separated values match any of them, as in the original API '''
        served = self.served()
        cases = [
            ('area_id', 'drivebc.ca/10,drivebc.ca/11', lambda e: e['areas'][0]['id']),
            ('area_id', 'drivebc.ca/12, drivebc.ca/3', lambda e: e['areas'][0]['id']),
            ('severity', 'MINOR,MAJOR', lambda e: e['severity']),
            ('event_type', 'INCIDENT,CONSTRUCTION', lambda e: e['event_type']),
            ('event_subtype', 'HAZARD,ROAD_MAINTENANCE', first_subtype),
            ('road_name', 'Highway 1,Highway 97', lambda e: e['roads'][0]['name']),
        ]
        for param, value, served_value in cases:
            wanted = {part.strip() for part in value.split(',')}
            expected = {e['id'].split('/', 1)[1] for e in served if served_value(e) in wanted}
            response = self.client.get(EVENTS_URL, {param: value, 'limit': 500})
            self.assertEqual(response.status_code, 200, value)
            self.assertEqual(ids(response), expected, f'{param}={value}')
            self.assertGreater(len(expected), len(ids(self.client.get(
                EVENTS_URL, {param: value.split(',')[0], 'limit': 500}))), value)

        for param in ('severity', 'event_type', 'event_subtype'):
            response = self.client.get(EVENTS_URL, {param: 'MINOR,NOT_A_VALUE'})
            self.assertEqual(response.status_code, 400, param)

    def test_road_name(self):
        for name in ('Highway 1', 'Highway 1A', 'Highway 97', 'Other Roads'):
            self.assert_filter('road_name', name, lambda e: e['roads'][0]['name'])

        self.assertEqual(len(ids(self.client.get(EVENTS_URL, {'road_name': 'Highway 1'}))), 2)
        # Ignores case, including for locations spelled Hwy
        for name in ('highway 1', 'HIGHWAY 1', 'HighWay 1'):
            self.assertEqual(len(ids(self.client.get(EVENTS_URL, {'road_name': name}))), 2, name)

    def test_repeated_values(self):
        ''' Repeating a value matches the same events as giving it once, at the same cost '''
        for param, value in (
            ('road_name', 'Highway 1'),
            ('event_subtype', 'HAZARD'),
            ('severity', 'MINOR'),
            ('area_id', 'drivebc.ca/3'),
        ):
            once = ids(self.client.get(EVENTS_URL, {param: value, 'limit': 500}))
            with CaptureQueriesContext(connection) as queries:
                repeated = self.client.get(EVENTS_URL, {param: ','.join([value] * 300), 'limit': 500})
            self.assertEqual(ids(repeated), once, param)
            sql = queries.captured_queries[-1]['sql']
            self.assertLess(len(sql), 20000, param)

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
        response = self.client.get(EVENTS_URL, {'jurisdiction': 'DRIVEBC.CA'})
        self.assertEqual(response.status_code, 400)
        self.assertEqual(response.json(), {
            'error': "Invalid parameter value: 'DRIVEBC.CA' is not a valid jurisdiction.",
            'error_code': 1005,
        })

        everything = ids(self.client.get(EVENTS_URL, {'limit': 500}))
        self.assertEqual(ids(self.client.get(EVENTS_URL, {'jurisdiction': 'drivebc.ca', 'limit': 500})), everything)
        self.assertEqual(ids(self.client.get(EVENTS_URL, {'jurisdiction': 'other.ca'})), set())

        # Other values are still checked for another jurisdiction
        for params in ({'severity': 'BAD'}, {'created': 'soon'}, {'bbox': '1,2'}, {'in_effect_on': 'never'}):
            response = self.client.get(EVENTS_URL, {'jurisdiction': 'other.ca', **params})
            self.assertEqual(response.status_code, 400, params)


@patch('config.settings.django.SHOW_DEBUG_TOOLBAR', False)
class TestServedRoadName(TestCase):
    ''' road_name is filtered in SQL, which must give the name get_road_name serves '''

    @classmethod
    def setUpTestData(cls):
        route = Route.objects.create(id=99016, name='Highway 16')
        segment = Segment.objects.create(
            id='1', route=route, name='Prince George to McBride', description='Highway 16, Prince George to McBride', sorting_order=1,
            primary_mp=0, primary_point=Point(PRINCE_GEORGE, srid=4326),
            secondary_mp=1, secondary_point=Point(KAMLOOPS, srid=4326),
        )
        starts = [
            {'name': 'Hwy 1'},
            {'name': 'hwy 1'},
            {'name': 'Hwy 1 Hwy'},
            {'name': 'Highway 1A'},
            {'name': 'Trans-Canada Highway', 'ROAD_NAME_ALIAS1': 'Highway 1'},
            {'name': 'Unknown Road', 'ROAD_NAME_FULL': 'Unknown Road', 'ROAD_NAME_ALIAS4': 'Hwy 97'},
            {'name': '', 'ROAD_NAME_ALIAS2': 'Highway 5'},
            {'name': 'Lac Le Jeune Road'},
            {},
        ]
        for start in starts:
            make_event(start={**start, 'coords': list(KAMLOOPS)})
            make_event(start={**start, 'coords': list(KAMLOOPS)}, event_type=EventType.ROAD_CONDITION, segment=segment)
            make_event(start={**start, 'coords': list(KAMLOOPS)}, event_type=EventType.ROAD_CONDITION)

    def test_matches_get_road_name(self):
        events = published_events().annotate(served=served_road_name()).order_by('id')
        self.assertEqual(len(events), 27)
        for event in events:
            self.assertEqual(event.served, get_road_name(event), event.start)

        names = {event.served for event in events}
        self.assertTrue({'Highway 1', 'Highway 1A', 'Highway 97', 'Highway 5', 'Highway 16', 'Other Roads'} <= names, names)

    def test_case_is_compared_in_python(self):
        ''' As get_road_name(event).lower() was, even where Postgres lowers letters differently '''
        Route.objects.filter(id=99016).update(name='İnce Road')
        served = sum(get_road_name(event) == 'İnce Road' for event in published_events())
        self.assertGreater(served, 0)
        for value, expected in (('İnce Road', served), ('İNCE ROAD', served), ('ince road', 0)):
            response = self.client.get(EVENTS_URL, {'road_name': value, 'limit': 500})
            self.assertEqual(len(response.json()['events']), expected, value)

        response = self.client.get(EVENTS_URL, {'road_name': 'Other Roads,\x00'})
        self.assertEqual(response.status_code, 200)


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
        # Without an operator the time must match exactly
        self.assertEqual(ids(self.get(created='2026-06-01T00:00:00Z')), {self.new.id})
        self.assertEqual(ids(self.get(created='2026-01-01')), set())
        self.assertEqual(ids(self.get(created='>=2026-06-01T00:00:00Z')), {self.new.id})
        self.assertEqual(ids(self.get(created='<=2025-01-01T00:00:00Z')), {self.old.id})
        self.assertEqual(ids(self.get(created='>2025-12-31T16:00:00-08:00')), {self.new.id})
        # An unencoded + in a query string arrives as a space: 2026-05-31T23:30Z
        self.assertEqual(ids(self.get(created='>2026-06-01T07:30:00 08:00')), {self.new.id})
        # Without an offset, times are in the jurisdiction's timezone
        self.assertEqual(ids(self.get(created='<2024-12-31T16:30:00')), {self.old.id})

    def test_offsets(self):
        ''' Offsets Postgres can store, under 16 hours and in whole seconds '''
        self.assertEqual(self.get(created='>2026-01-01T00:00:00+15:59').status_code, 200)
        for value in ('>2026-01-01T00:00:00+16:00', '>2026-01-01T00:00:00-23:59', '>2026-01-01T00:00:00+05:00:00.5'):
            response = self.get(created=value)
            self.assertEqual(response.status_code, 400, value)
        response = self.get(in_effect_on='2026-01-01T00:00:00+16:00')
        self.assertEqual(response.status_code, 400)

    def test_latest_time(self):
        ''' The last second there is: nothing is after it, and everything before '''
        both = {self.old.id, self.new.id}
        for operator, expected in (('>', set()), ('>=', set()), ('', set()), ('<', both), ('<=', both)):
            for value in (f'{operator}9999-12-31T23:59:59Z', f'{operator}9999-12-31T23:59:59'):
                response = self.get(created=value)
                self.assertEqual(response.status_code, 200, value)
                self.assertEqual(ids(response), expected, value)

    def test_updated(self):
        Event.objects.filter(uuid=self.old.uuid).update(last_updated=utc(2025, 1, 2))

        self.assertEqual(ids(self.get(updated='<2026-01-01T00:00:00Z')), {self.old.id})
        self.assertEqual(ids(self.get(updated='>2026-01-01T00:00:00Z')), {self.new.id})

    def test_whole_seconds(self):
        # Events are served, and were published, to the second
        Event.objects.all().delete()
        event = make_event(created=datetime(2026, 6, 1, 0, 0, 0, 500000, tzinfo=timezone.utc))
        served = self.get().json()['events'][0]['created']
        self.assertEqual(served, '2026-05-31T17:00:00-07:00')

        for operator, found in (('>', False), ('>=', True), ('', True), ('<=', True), ('<', False)):
            self.assertEqual(ids(self.get(created=operator + served)), {event.id} if found else set(), operator)

    def test_invalid(self):
        for params in ({'created': 'yesterday'}, {'updated': '<2026-13-01'}):
            response = self.client.get(EVENTS_URL, params)
            self.assertEqual(response.status_code, 400)
            self.assertEqual(response.json(), {
                'error': f"Invalid parameter value: '{list(params)[0]}' date is not valid or in ISO-8601 format.",
                'error_code': 1005,
            })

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

        self.assertEqual(self.get(in_effect_on='soon').json(), {
            'error': "Invalid parameter value: 'in_effect_on' date is not in valid ISO-8601 format.",
            'error_code': 1005,
        })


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
        # Corners in either order, with spaces
        self.assertEqual(ids(self.get(bbox='-122.45, 49.49, -123.45, 48.99')), {self.vancouver.id})

        for value in ('1,2,3', 'a,b,c,d', '-122,49,-122,50', '49,-123.45,49.49,-122.45', 'nan,nan,nan,nan', '-200,49,-122,50'):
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

        # No tolerance matches an event exactly at the point, as saved (to 5 places)
        lon, lat = (round(value, 5) for value in LIONS_GATE)
        self.assertEqual(ids(self.get(geography=f'POINT({lat} {lon})', tolerance=0)), {self.vancouver.id})
        self.assertEqual(ids(self.get(geography=near, tolerance=0)), set())

    def test_tolerance_must_be_numeric(self):
        for value in ('far', 'nan'):
            response = self.get(geography='POINT(49.3 -123.1)', tolerance=value)
            self.assertEqual(response.json(), {
                'error': "Invalid parameter value: 'tolerance' must be numeric.",
                'error_code': 1005,
            })

    def test_tolerance_alone_is_ignored(self):
        self.assertEqual(len(ids(self.get(tolerance=1000))), 3)

    def test_ascii_numbers_only(self):
        ''' bbox and tolerance must be plain decimal numbers, as in the original '''
        response = self.get(bbox='-123_4,48.99,-122.45,49.49')
        self.assertEqual(response.status_code, 400)
        self.assertEqual(response.json()['error_code'], 1003)

        response = self.get(geography='POINT(49.315059 -123.138925)', tolerance='5_000')
        self.assertEqual(response.status_code, 400)
        self.assertEqual(response.json()['error'], "Invalid parameter value: 'tolerance' must be numeric.")

        self.assertEqual(ids(self.get(bbox=' -123.45 ,48.99,-122.45,4.949e1')), {self.vancouver.id})

    def test_geography_errors(self):
        response = self.get(geography='POINT(49.3 -123.1)')
        self.assertEqual(response.status_code, 400)
        self.assertEqual(response.json(), {
            'error': "Missing parameter value: 'tolerance' must be specified with 'geography' filter.",
            'error_code': 1004,
        })

        for params in (
            {'geography': 'LINESTRING(49 -123, 50 -122)', 'tolerance': '1000'},
            {'geography': 'nowhere', 'tolerance': '1000'},
            {'geography': 'POINT EMPTY', 'tolerance': '1000'},
            {'geography': 'POINT(nan nan)', 'tolerance': '1000'},
            {'geography': 'POINT(200 200)', 'tolerance': '1000'},
            {'geography': 'POINT(49.3 -123.1)', 'tolerance': 'far'},
            {'geography': 'POINT(49.3 -123.1)', 'tolerance': 'nan'},
            {'geography': 'POINT(49.3 -123.1)', 'tolerance': '-5'},
            # Curves, which GEOS reads but Django has no class for
            {'geography': 'CIRCULARSTRING(49 -123, 49.5 -122.5, 50 -122)', 'tolerance': '1000'},
            {'geography': 'CURVEPOLYGON(CIRCULARSTRING(0 0, 1 1, 1 0, 0 0))', 'tolerance': '1000'},
        ):
            response = self.client.get(EVENTS_URL, params)
            self.assertEqual(response.status_code, 400, params)
            self.assertIn(response.json()['error_code'], (1003, 1004, 1005), params)
