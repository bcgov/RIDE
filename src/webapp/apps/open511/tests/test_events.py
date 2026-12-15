from datetime import datetime, timedelta, timezone
from unittest.mock import patch

from django.db import connection
from django.test import TestCase
from django.test.utils import CaptureQueriesContext

from apps.events.enums import EventType
from apps.events.models import Event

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
    point_geometry,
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

    def test_ferry_situations_sent_without_a_subtype_are_served_without_one(self):
        from apps.open511.filters import NO_SUBTYPE_SITUATIONS
        for event_type in (INCIDENT, PLANNED_EVENT):
            make_event(event_type=event_type, situation=NO_SUBTYPE_SITUATIONS[0])

        for served in self.client.get(EVENTS_URL).json()['events']:
            self.assertEqual(served['event_subtypes'], [])

        xml = self.client.get(EVENTS_URL, {'format': 'xml'}).content.decode()
        self.assertEqual(xml.count('<event_subtypes></event_subtypes>'), 2)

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

        # Active events come first
        everything = self.client.get(EVENTS_URL, {'status': 'ALL'}).json()['events']
        self.assertEqual([e['status'] for e in everything], ['ACTIVE', 'ARCHIVED'])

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

    def test_ascii_integers_only(self):
        ''' As in the original, limit and offset must be plain integers '''
        for params in ({'limit': '1_0'}, {'limit': '\u0663'}, {'offset': '1_0'}, {'offset': '\u0663'}, {'limit': '2.0'}):
            response = self.client.get(EVENTS_URL, params)
            self.assertEqual(response.status_code, 400, params)
            self.assertEqual(response.json()['error_code'], 1003, params)

        self.assertEqual(len(self.page(limit=' +3 ')['events']), 3)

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
        self.assertEqual(list(middle['pagination']), ['previous_url', 'offset', 'next_url'])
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

    def test_offset_edges(self):
        # As in the original, a negative offset is the first page
        first = self.page(offset=-1, limit=2)
        self.assertEqual([e['id'] for e in first['events']], [f'drivebc.ca/{e.id}' for e in self.events[:2]])
        self.assertEqual(first['pagination']['offset'], '0')

        for offset in ('9223372036854775807', '99999999999999999999'):
            for params in ({}, {'road_name': 'Highway 1'}, {'format': 'xml'}):
                response = self.client.get(EVENTS_URL, {'offset': offset, **params})
                self.assertEqual(response.status_code, 200, (offset, params))

    def test_order(self):
        Event.objects.filter(uuid=self.events[1].uuid).update(status='Inactive')
        expected = [f'drivebc.ca/{e.id}' for e in self.events]

        active_first = expected[:1] + expected[2:] + expected[1:2]

        # Active events first, then in the order they were recorded, on every page
        self.assertEqual([e['id'] for e in self.page(status='ALL')['events']], active_first)
        self.assertEqual([e['id'] for e in self.page(status='ALL', offset=0)['events']], active_first)

        # Following next_url lists every event once
        listed, url = [], f'{EVENTS_URL}?status=ALL&limit=2'
        while url:
            data = self.client.get(url).json()
            listed += [e['id'] for e in data['events']]
            url = data['pagination'].get('next_url')
        self.assertEqual(listed, active_first)

        # Sort parameters are ignored, as they were by the original
        for params in ({'sort': '-created'}, {'order': 'desc'}, {'order_by': 'updated'}):
            self.assertEqual([e['id'] for e in self.page(status='ALL', **params)['events']], active_first)

    def test_default_and_maximum_limit(self):
        for i in range(44):
            make_event(created=datetime(2026, 2, 1, tzinfo=timezone.utc))

        data = self.page()
        self.assertEqual(len(data['events']), 50)
        self.assertEqual(data['pagination']['next_url'], '/api/open511/events?offset=50&limit=50')

        self.assertEqual(len(self.page(limit=500)['events']), 51)

        response = self.client.get(EVENTS_URL, {'limit': 501})
        self.assertEqual(response.status_code, 400)
        self.assertEqual(response.json(), {
            'error': "Limit out of acceptable range: 'limit' cannot exceed 500",
            'error_code': 1005,
        })

    def test_invalid_values(self):
        for params, code in [
            ({'limit': 'abc'}, 1003),
            ({'offset': '1.5'}, 1003),
            ({'limit': '-1'}, 1005),
            ({'limit': '0'}, 1005),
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

    def test_cors_preflight_from_any_origin(self):
        response = self.client.options(
            EVENTS_URL,
            HTTP_ORIGIN='https://example.com',
            HTTP_ACCESS_CONTROL_REQUEST_METHOD='GET',
            HTTP_ACCESS_CONTROL_REQUEST_HEADERS='cache-control,pragma',
        )
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response['Access-Control-Allow-Origin'], '*')
        self.assertEqual(response['Access-Control-Allow-Methods'], 'GET, OPTIONS')
        self.assertEqual(response['Access-Control-Allow-Headers'], 'cache-control,pragma')

        # The discovery document without its trailing slash too
        response = self.client.options(
            '/api/open511',
            HTTP_ORIGIN='https://example.com',
            HTTP_ACCESS_CONTROL_REQUEST_METHOD='GET',
        )
        self.assertEqual(response['Access-Control-Allow-Origin'], '*')

    def test_json_like_the_original(self):
        make_event(additional='Café closed', geometry=point_geometry(-131, 58))
        response = self.client.get(EVENTS_URL)
        # Non-ASCII text is escaped, and whole coordinates are integers
        self.assertIn(b'Caf\\u00e9', response.content)
        self.assertEqual(response.json()['events'][0]['geography']['coordinates'], [-131, 58])
        self.assertIn(b'"coordinates":[-131,58]', response.content)

        # Errors are indented by four spaces
        response = self.client.get(EVENTS_URL, {'status': 'NOPE'})
        self.assertTrue(response.content.startswith(b'{\n    "error": '), response.content)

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


class TestCoordinates(TestCase):
    ''' Coordinates read from WKB are the ones GEOS gives '''

    def test_matches_get_coordinates(self):
        from django.contrib.gis.geos import LineString, MultiPoint, Point, Polygon

        from apps.events.open511 import get_coordinates
        from apps.open511.serializers import coordinates

        event = Event(start={'coords': [-120.5, 50.25]})
        geometries = [
            None,
            Point(-122.14, 52.13, srid=4326),
            Point(-122, 52, srid=4326),
            Point(srid=4326),
            Point(-122.14, 52.13, 7.5, srid=4326),
            LineString((-122.14, 52.13), (-122.0, 52.0), (-121.987654321, 51.123456789), srid=4326),
            LineString((-122.1, 52.1, 1), (-122.0, 52.0, 2), srid=4326),
            Polygon(((0, 0), (0, 1), (1, 1), (0, 0)), srid=4326),
            MultiPoint(Point(1, 2), Point(3, 4), srid=4326),
        ]
        for geometry in geometries:
            self.assertEqual(coordinates(event, geometry), get_coordinates(event, geometry), geometry and geometry.wkt)


class TestRoadState(TestCase):
    def test_impact_ids_as_text(self):
        ''' Impact ids stored as text match, as they do in the push's query '''
        from apps.events.open511 import get_road_state

        closed = closed_impact()
        closed_ids = {str(closed.id)}
        for impact_id in (closed.id, str(closed.id)):
            event = Event(impacts=[{'id': impact_id}])
            self.assertEqual(get_road_state(event, closed_ids), 'CLOSED', repr(impact_id))
            self.assertEqual(get_road_state(event), 'CLOSED', repr(impact_id))

        self.assertEqual(get_road_state(Event(impacts=[{'id': open_impact().id}]), closed_ids), 'ALL_LANES_OPEN')

    def test_impact_ids_as_numbers(self):
        ''' An id stored as 5.0 matches impact 5, as it does in the push's query '''
        from apps.events.open511 import get_road_state

        closed = closed_impact()
        event = Event(impacts=[{'id': float(closed.id)}])
        self.assertEqual(get_road_state(event, {str(closed.id)}), 'CLOSED')
        self.assertEqual(get_road_state(event), 'CLOSED')


@patch('config.settings.django.SHOW_DEBUG_TOOLBAR', False)
class TestTwoPointGeometry(TestCase):
    def test_start_point(self):
        '''
        A collection of a start and an end point is served (and pushed) as its
        start point; the push used to fail on it
        '''
        from django.contrib.gis.geos import GeometryCollection, Point

        from apps.events.open511 import get_primary_geometry

        geometry = GeometryCollection(Point(-122.14, 52.13), Point(-122.0, 52.0), srid=4326)
        event = make_event(geometry=geometry)
        self.assertEqual(get_primary_geometry(event).coords, (-122.14, 52.13))

        served = self.client.get(f'{EVENTS_URL}/drivebc.ca/{event.id}').json()['events'][0]
        self.assertEqual(served['geography'], {'type': 'Point', 'coordinates': [-122.14, 52.13]})


@patch('config.settings.django.SHOW_DEBUG_TOOLBAR', False)
class TestUnusualEvents(TestCase):
    ''' One odd event must not break the list it is in '''

    def test_empty_geometry(self):
        ''' An empty collection is served as a Point at the start, like no geometry '''
        from django.contrib.gis.geos import GeometryCollection

        event = make_event(geometry=GeometryCollection(srid=4326), coords=(-122.14, 52.13))
        response = self.client.get(EVENTS_URL)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(
            events_by_id(response)[f'drivebc.ca/{event.id}']['geography'],
            {'type': 'Point', 'coordinates': [-122.14, 52.13]},
        )

    def test_segment_description_without_comma(self):
        ''' The IVR text of a bulk road condition whose segment description has no comma '''
        from django.contrib.gis.geos import Point

        from apps.segments.models import Route, Segment

        route = Route.objects.create(id=99017, name='Highway 17')
        segment = Segment.objects.create(
            id='2', route=route, name='Highway 17', description='Highway 17', sorting_order=1,
            primary_mp=0, primary_point=Point(-123.4, 48.5, srid=4326),
            secondary_mp=1, secondary_point=Point(-123.3, 48.6, srid=4326),
        )
        event = make_event(event_type='ROAD_CONDITION', segment=segment, conditions=[{'label': 'Snow covered'}])
        self.assertIn('Snow covered Highway 17.', event.ivr)

        # Older events may have no stored IVR text, so it is built when served
        Event.objects.filter(pk=event.pk).update(ivr='')
        response = self.client.get(EVENTS_URL)
        self.assertEqual(response.status_code, 200)
        self.assertIn('Snow covered Highway 17.', events_by_id(response)[f'drivebc.ca/{event.id}']['description'])


@patch('config.settings.django.SHOW_DEBUG_TOOLBAR', False)
class TestStoredIvr(TestCase):
    def test_last_update_is_this_edit(self):
        ''' An edit's text ends with its own time, as the push builds it, not the previous edit's '''
        from apps.events.open511 import build_event_description

        event = make_event()
        Event.objects.filter(pk=event.pk).update(last_updated=datetime(2020, 1, 1, tzinfo=timezone.utc))
        event.refresh_from_db()

        event.severity = 'Major'
        event.save()

        saved = Event.objects.get(pk=event.pk)
        self.assertNotIn('2020', saved.ivr)
        self.assertEqual(saved.ivr, build_event_description(saved, ivr=True))

        served = self.client.get(f'{EVENTS_URL}/drivebc.ca/{event.id}').json()['events'][0]
        self.assertEqual(served['description'], build_event_description(saved, ivr=True))

    def test_unchanged_save_adds_no_version(self):
        ''' The time in the text is not a change: saving again later, with nothing changed, adds no version '''
        from apps.events.open511 import build_event_description

        first_save = datetime(2026, 7, 14, 21, 44, 12, tzinfo=timezone.utc)
        with patch('django.utils.timezone.now', return_value=first_save):
            event = make_event(approved=False)

        self.assertIn('Last update: July 14th, 2026 at 2:44pm', event.ivr)

        later = first_save + timedelta(minutes=5)
        with patch('django.utils.timezone.now', return_value=later):
            again = Event.objects.get(pk=event.pk)
            again.save()

            # nothing saved, and the instance is as it was loaded
            stored = Event.objects.get(id=event.id)
            self.assertEqual((stored.pk, stored.version, stored.last_updated, stored.ivr),
                             (event.pk, 0, first_save, event.ivr))
            self.assertEqual((again.pk, again.last_updated, again.ivr), (event.pk, first_save, event.ivr))

            # a change is still a new version, with its own time in the text
            again.severity = 'Major'
            again.save()

        self.assertEqual(Event.objects.filter(id=event.id).count(), 2)
        changed = Event.objects.get(id=event.id, latest=True)
        self.assertEqual((changed.version, changed.last_updated), (1, later))
        self.assertIn('Last update: July 14th, 2026 at 2:49pm', changed.ivr)
        self.assertEqual(changed.ivr, build_event_description(changed, ivr=True))
        self.assertEqual(Event.objects.get(pk=event.pk).ivr, event.ivr)

    def test_unchanged_save_with_stale_text_is_a_new_version(self):
        ''' Text that no longer matches the event is rebuilt by the next save, as before '''
        event = make_event(approved=False)
        Event.objects.filter(pk=event.pk).update(ivr='Stale.')

        Event.objects.get(pk=event.pk).save()

        latest = Event.objects.get(id=event.id, latest=True)
        self.assertEqual(latest.version, 1)
        self.assertNotEqual(latest.ivr, 'Stale.')

    def test_stale_text_rebuilt(self):
        ''' Migration 0026_rebuild_ivr rebuilds the text of the versions that are read, and no others '''
        from importlib import import_module

        from django.apps import apps

        from apps.events.open511 import build_event_description

        first = make_event()
        current = make_event(id=first.id, severity='Major')
        Event.objects.filter(pk__in=[first.pk, current.pk]).update(ivr='Stale.')

        with patch('builtins.print'):
            import_module('apps.events.migrations.0026_rebuild_ivr').rebuild_ivr(apps, None)

        current.refresh_from_db()
        self.assertEqual(current.ivr, build_event_description(current, ivr=True))
        self.assertEqual(Event.objects.get(pk=first.pk).ivr, 'Stale.')

    def test_segment_place_with_commas(self):
        ''' Everything after the road name, not only up to the next comma '''
        from django.contrib.gis.geos import Point

        from apps.segments.models import Route, Segment

        route = Route.objects.create(id=99013, name='Highway 13')
        segment = Segment.objects.create(
            id='3', route=route, name='Highway 13', sorting_order=1,
            description='Highway 13, between the border (Osoyoos, south) and Highway 1',
            primary_mp=0, primary_point=Point(-119.4, 49.0, srid=4326),
            secondary_mp=1, secondary_point=Point(-119.5, 49.1, srid=4326),
        )
        event = make_event(event_type='ROAD_CONDITION', segment=segment, conditions=[{'label': 'Snow covered'}])
        self.assertIn('Snow covered between the border (Osoyoos, south) and Highway 1.', event.ivr)


@patch('config.settings.django.SHOW_DEBUG_TOOLBAR', False)
class TestIdPlaceholders(TestCase):
    def test_not_served(self):
        ''' The admin's id sequence placeholders were never published '''
        from apps.events.models import ID_PLACEHOLDER_NOTE

        placeholder = make_event(status='Inactive', additional=ID_PLACEHOLDER_NOTE, geometry=None, start={})
        archived = make_event(status='Inactive')

        response = self.client.get(f'{EVENTS_URL}?status=ALL')
        self.assertIn(f'drivebc.ca/{archived.id}', events_by_id(response))
        self.assertNotIn(f'drivebc.ca/{placeholder.id}', events_by_id(response))
        self.assertEqual(self.client.get(f'{EVENTS_URL}/drivebc.ca/{placeholder.id}').status_code, 404)
