import xml.etree.ElementTree as ET
from unittest.mock import patch

from django.test import TestCase

from apps.events.models import Event

from .helpers import LIVE_EVENT_XML, PLANNED_EVENT, closed_impact, line_geometry, make_event, point_geometry

EVENTS_URL = '/api/open511/events'
GML = '{http://www.opengis.net/gml}'
EXT = '{https://drivebc.ca/api/open511-extensions}'
# The original put road delays in an http namespace
ROAD_EXT = '{http://drivebc.ca/api/open511-extensions}'


def shape(element):
    ''' Tags and link rels, in document order '''
    return [(child.tag, child.get('rel')) for child in element.iter()]


@patch('config.settings.django.SHOW_DEBUG_TOOLBAR', False)
class TestEventsXml(TestCase):
    def get_xml(self, url=EVENTS_URL, **params):
        response = self.client.get(url, {'format': 'xml', **params})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response['Content-Type'], 'application/xml; charset=utf-8')
        return ET.fromstring(response.content)

    def test_matches_the_live_api(self):
        # RIDE stores coordinates to five decimals
        make_event(event_type=PLANNED_EVENT, coords=(-117.28145, 51.49119))

        root = self.get_xml()
        live = ET.fromstring(LIVE_EVENT_XML)

        self.assertEqual(root.tag, 'open511')
        self.assertEqual(root.get('version'), 'v1')
        self.assertEqual(root.get('{http://www.w3.org/XML/1998/namespace}lang'), 'en')
        self.assertEqual(root.get('{http://www.w3.org/XML/1998/namespace}base'), 'http://testserver/api/open511')
        self.assertEqual([(c.tag, c.get('rel')) for c in root], [(c.tag, c.get('rel')) for c in live])
        self.assertEqual(shape(root.find('events/event')), shape(live.find('events/event')))

        link = root.find('link[@rel="self"]')
        self.assertEqual(link.get('href'), '/api/open511/events')

        position = root.find(f'events/event/geography/{GML}Point/{GML}pos')
        self.assertEqual(position.text, '51.49119 -117.28145')  # latitude first

    def test_matches_json(self):
        event = make_event(
            delay_amount=10,
            impacts=[{'id': closed_impact().id}],
            additional='Use the <detour> & "expect" delays',
            geometry=line_geometry((-122.14, 52.13), (-122.10, 52.20)),
        )
        served = self.client.get(EVENTS_URL).json()['events'][0]
        element = self.get_xml().find('events/event')

        self.assertEqual(element.findtext('id'), f'drivebc.ca/{event.id}')
        self.assertEqual(element.findtext('description'), served['description'])
        self.assertEqual(element.findtext(f'{EXT}ivr_message'), served['+ivr_message'])
        self.assertIn('<detour> & "expect"', element.findtext('description'))
        for field in ('headline', 'severity', 'status', 'created', 'updated', 'event_type'):
            self.assertEqual(element.findtext(field), served[field], field)

        self.assertEqual(element.find('link[@rel="self"]').get('href'), served['url'])
        self.assertEqual(element.find('link[@rel="jurisdiction"]').get('href'), served['jurisdiction_url'])
        self.assertEqual([e.text for e in element.find('event_subtypes')], served['event_subtypes'])
        self.assertEqual([e.text for e in element.find('schedule/intervals')], served['schedule']['intervals'])

        road = element.find('roads/road')
        self.assertEqual(road.findtext('state'), 'CLOSED')
        self.assertEqual(road.findtext(f'{ROAD_EXT}delay'), '10 minutes')

        area = element.find('areas/area')
        self.assertEqual(area.findtext('id'), 'drivebc.ca/7')
        self.assertEqual(area.find('link[@rel="self"]').get('href'), 'http://www.geonames.org/8630134')

        positions = element.find(f'geography/{GML}LineString/{GML}posList').text
        self.assertEqual(positions, '52.13 -122.14 52.2 -122.1')

    def test_pagination_links(self):
        for _ in range(3):
            make_event(geometry=point_geometry(-122.14, 52.13))

        pagination = self.get_xml(limit=1, offset=1).find('pagination')
        self.assertEqual(pagination.findtext('offset'), '1')
        self.assertEqual(pagination.find('link[@rel="prev"]').get('href'),
                         '/api/open511/events?format=xml&offset=0&limit=1')
        self.assertEqual(pagination.find('link[@rel="next"]').get('href'),
                         '/api/open511/events?format=xml&offset=2&limit=1')

    def test_accept_header(self):
        make_event()
        response = self.client.get(EVENTS_URL, HTTP_ACCEPT='application/xml')
        self.assertEqual(response['Content-Type'], 'application/xml; charset=utf-8')
        self.assertEqual(ET.fromstring(response.content).tag, 'open511')

        for accept in ('text/xml', 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'):
            response = self.client.get(EVENTS_URL, HTTP_ACCEPT=accept)
            self.assertEqual(response['Content-Type'], 'application/xml; charset=utf-8', accept)

        # JSON by default, never a 406
        for accept in ('*/*', 'text/html', 'text/plain', 'application/xml;q=0.5,application/json'):
            response = self.client.get(EVENTS_URL, HTTP_ACCEPT=accept)
            self.assertEqual(response.status_code, 200, accept)
            self.assertEqual(response['Content-Type'], 'application/json', accept)

        # format wins over Accept
        response = self.client.get(EVENTS_URL, {'format': 'xml'}, HTTP_ACCEPT='application/json')
        self.assertEqual(response['Content-Type'], 'application/xml; charset=utf-8')

    def test_unknown_format(self):
        for value in ('JSON', 'XML', 'geojson', ''):
            response = self.client.get(EVENTS_URL, {'format': value})
            self.assertEqual(response.status_code, 400, value)
            self.assertEqual(response.json(), {
                'error': "Invalid format requested.: Valid format values are 'xml', 'json', 'csv', 'kml'",
                'error_code': 1001,
            })

        # The original listed csv, but always failed with this
        response = self.client.get(EVENTS_URL, {'format': 'csv'})
        self.assertEqual(response.status_code, 400)
        self.assertEqual(response.json(), {
            'error': 'Error processing OP5 event data: See log for details.',
            'error_code': 1008,
        })

    def test_illegal_characters_are_dropped(self):
        event = make_event()
        # Saving rebuilds the IVR text, so set it directly
        Event.objects.filter(uuid=event.uuid).update(ivr='Road closed.\x0b Use detour\x1b.\ufffe')
        root = self.get_xml()
        self.assertEqual(root.findtext('events/event/description'), 'Road closed. Use detour.')

    def test_base_is_the_api_root(self):
        make_event()
        root = self.get_xml()
        self.assertEqual(root.get('{http://www.w3.org/XML/1998/namespace}base'), 'http://testserver/api/open511')
        self.assertEqual(root.find('link[@rel="up"]').get('href'), '')

    def test_single_event(self):
        event = make_event()
        root = self.get_xml(f'{EVENTS_URL}/drivebc.ca/{event.id}')
        self.assertEqual(root.findtext('events/event/id'), f'drivebc.ca/{event.id}')
        self.assertEqual(root.find('link[@rel="up"]').get('href'), '/api/open511/events')

    def test_errors(self):
        response = self.client.get(EVENTS_URL, {'format': 'xml', 'status': 'NOPE'})
        self.assertEqual(response.status_code, 400)

        root = ET.fromstring(response.content)
        self.assertEqual(root.attrib, {'version': 'v1'})
        self.assertEqual(root.findtext('error_code'), '1005')
        self.assertIn("'status'", root.findtext('error'))
