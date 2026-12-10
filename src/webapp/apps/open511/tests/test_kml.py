import json
import xml.etree.ElementTree as ET
from unittest.mock import patch

from django.test import SimpleTestCase, TestCase

from apps.open511.kml import events_kml

from .helpers import TEST_DATA, ids, line_geometry, make_event, point_geometry

EVENTS_URL = '/api/open511/events'
KML = '{http://www.opengis.net/kml/2.2}'
KML_TYPE = 'application/vnd.google-earth.kml+xml; charset=utf-8'


class TestKmlLayout(SimpleTestCase):
    def test_matches_the_live_api_byte_for_byte(self):
        # Live JSON and live KML for the same events: a Point, and Points with a LineString
        for name in ('live_kml_one_event', 'live_kml_three_events'):
            events = json.loads((TEST_DATA / f'{name}.json').read_text())['events']
            self.assertEqual(events_kml(events).encode(), (TEST_DATA / f'{name}.kml').read_bytes(), name)

    def test_cdata_terminator_is_split(self):
        from apps.open511.kml import cdata

        self.assertEqual(''.join(cdata('a]]>b')), '<![CDATA[a]]]]><![CDATA[>b]]>')

    def test_text_is_escaped(self):
        events = json.loads((TEST_DATA / 'live_kml_one_event.json').read_text())['events']
        events[0]['description'] = 'Closed ]]> past exit <5 & <script>alert(1)</script>'
        root = ET.fromstring(events_kml(events))
        description = root.findtext(f'{KML}Document/{KML}Folder/{KML}Placemark/{KML}description')
        # The description is HTML, so event text is escaped to stay text
        self.assertIn('Closed ]]&gt; past exit &lt;5 &amp; &lt;script&gt;alert(1)&lt;/script&gt;', description)
        self.assertNotIn('<script>', description)


@patch('config.settings.django.SHOW_DEBUG_TOOLBAR', False)
class TestKmlResponses(TestCase):
    def placemarks(self, response):
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response['Content-Type'], KML_TYPE)
        self.assertEqual(response['Access-Control-Allow-Origin'], '*')
        return ET.fromstring(response.content).findall(f'{KML}Document/{KML}Folder/{KML}Placemark')

    def test_events(self):
        point = make_event(geometry=point_geometry(-122.14, 52.13))
        line = make_event(geometry=line_geometry((-122.14, 52.13), (-122.10, 52.20)))
        archived = make_event(status='Inactive')

        placemarks = self.placemarks(self.client.get(EVENTS_URL, {'format': 'kml'}))
        self.assertEqual(len(placemarks), 2)
        coordinates = [p.findtext(f'.//{KML}coordinates').strip() for p in placemarks]
        self.assertEqual(coordinates, ['-122.14,52.13, 0', '-122.14,52.13 -122.1,52.2'])
        self.assertIn(f'drivebc.ca/{point.id}', placemarks[0].findtext(f'{KML}description'))
        self.assertIn(f'drivebc.ca/{line.id}', placemarks[1].findtext(f'{KML}description'))

        # Filters, limit and offset apply as in JSON
        archived_only = self.placemarks(self.client.get(EVENTS_URL, {'format': 'kml', 'status': 'ARCHIVED'}))
        self.assertIn(f'drivebc.ca/{archived.id}', archived_only[0].findtext(f'{KML}description'))
        self.assertEqual(len(self.placemarks(self.client.get(EVENTS_URL, {'format': 'kml', 'limit': 1}))), 1)
        self.assertEqual(len(self.placemarks(self.client.get(EVENTS_URL, {'format': 'kml', 'offset': 1}))), 1)

    def test_single_event(self):
        event = make_event()
        placemarks = self.placemarks(self.client.get(f'{EVENTS_URL}/drivebc.ca/{event.id}', {'format': 'kml'}))
        self.assertEqual(len(placemarks), 1)

    def test_errors_are_json(self):
        for url, params, code in (
            (EVENTS_URL, {'format': 'kml', 'status': 'NOPE'}, 1005),
            (f'{EVENTS_URL}/drivebc.ca/RIDE-0', {'format': 'kml'}, 1008),
        ):
            response = self.client.get(url, params)
            self.assertEqual(response['Content-Type'], 'application/json', url)
            self.assertEqual(response.json()['error_code'], code, url)

    def test_only_event_resources_offer_kml(self):
        for url in ('/api/open511/', '/api/open511/areas', '/api/open511/jurisdiction',
                    '/api/open511/jurisdictiongeography'):
            response = self.client.get(url, {'format': 'kml'})
            self.assertEqual(response.status_code, 400, url)
            self.assertEqual(response.json(), {
                'error': "Invalid format requested.: Valid format values are 'xml', 'json'",
                'error_code': 1001,
            })

    def test_not_from_accept(self):
        make_event()
        response = self.client.get(EVENTS_URL, HTTP_ACCEPT='application/vnd.google-earth.kml+xml')
        self.assertEqual(response['Content-Type'], 'application/json')
        self.assertEqual(len(ids(response)), 1)
