import xml.etree.ElementTree as ET
from unittest.mock import patch

from django.test import TestCase

from apps.open511.constants import AREAS_BY_NAME
from apps.organizations.models import ServiceArea

GML = '{http://www.opengis.net/gml}'
EXT = '{https://drivebc.ca/api/open511-extensions}'


@patch('config.settings.django.SHOW_DEBUG_TOOLBAR', False)
class TestStaticResources(TestCase):
    def get(self, url, **params):
        response = self.client.get(url, params)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response['Access-Control-Allow-Origin'], '*')
        return response

    def get_xml(self, url):
        return ET.fromstring(self.get(url, format='xml').content)

    def test_discovery(self):
        self.assertEqual(self.get('/api/open511/').json(), {
            'jurisdictions': [{
                'id': 'drivebc.ca',
                'name': 'Province of British Columbia',
                'url': '/api/open511/jurisdiction',
            }],
            'services': [
                {'service_type_url': 'http://open511.org/services/events', 'url': '/api/open511/events'},
                {'service_type_url': 'http://open511.org/services/areas', 'url': '/api/open511/areas'},
            ],
            'meta': {'version': 'v1', 'url': '/api/open511/'},
        })

        root = self.get_xml('/api/open511/')
        self.assertEqual(root.find('jurisdictions/jurisdiction/link[@rel="self"]').get('href'),
                         '/api/open511/jurisdiction')
        services = root.findall('services/service')
        self.assertEqual([s.find('link[@rel="self"]').get('href') for s in services],
                         ['/api/open511/events', '/api/open511/areas'])

    def test_areas(self):
        data = self.get('/api/open511/areas').json()
        self.assertEqual(len(data['areas']), 11)
        self.assertEqual(data['areas'][2], {
            'url': 'http://www.geonames.org/8630135',
            'name': 'Rocky Mountain District',
            'id': 'drivebc.ca/3',
        })
        self.assertEqual(data['pagination'], {'offset': 0})
        self.assertEqual(list(data['meta'].items()),
                         [('url', '/api/open511/areas'), ('version', 'v1'), ('up_url', '')])

        root = self.get_xml('/api/open511/areas')
        self.assertEqual(root.findtext('pagination/offset'), '0')
        self.assertEqual([a.findtext('id') for a in root.findall('areas/area')],
                         [f'drivebc.ca/{n}' for n in range(1, 12)])

    def test_areas_cover_every_district(self):
        districts = ServiceArea.objects.filter(parent__isnull=True).values_list('name', flat=True)
        self.assertEqual({f'{name} District' for name in districts}, set(AREAS_BY_NAME))

    def test_jurisdiction(self):
        jurisdiction = self.get('/api/open511/jurisdiction').json()['jurisdictions'][0]
        self.assertEqual(jurisdiction['id'], 'drivebc.ca')
        self.assertEqual(jurisdiction['geography_url'], '/api/open511/jurisdictiongeography')
        self.assertEqual(jurisdiction['timezone'], 'America/Vancouver')
        self.assertEqual(jurisdiction['languages'], ['en'])
        self.assertEqual(list(self.get('/api/open511/jurisdiction').json()['meta']), ['url', 'version', 'up_url'])
        # Emergency messages, which the original had, aren't served
        self.assertNotIn('+emergency_message', jurisdiction)
        self.assertNotIn('+ivr_message', jurisdiction)

        root = self.get_xml('/api/open511/jurisdiction')
        element = root.find('jurisdictions/jurisdiction')
        self.assertEqual(element.findtext('email'), 'DriveBC@gov.bc.ca')
        self.assertEqual(element.find('link[@rel="geography"]').get('href'), '/api/open511/jurisdictiongeography')
        self.assertIsNone(element.find(f'{EXT}emergency_message'))
        self.assertIsNone(element.find(f'{EXT}ivr_message'))

    def test_jurisdiction_geography(self):
        data = self.get('/api/open511/jurisdictiongeography').json()
        self.assertEqual(data['meta'], {'version': 'v1', 'url': '/api/open511/jurisdictiongeography', 'up_url': ''})

        polygon = data['geographies'][0]
        self.assertEqual(polygon['type'], 'Polygon')
        ring = polygon['coordinates'][0]
        self.assertEqual(ring[0], ring[-1])
        self.assertEqual(ring[0], [-131.76187062, 60.00146426])

        root = self.get_xml('/api/open511/jurisdictiongeography')
        positions = root.find(f'geographies/geography/{GML}Polygon/{GML}exterior/{GML}LinearRing/{GML}posList')
        values = positions.text.split()
        self.assertEqual(values[:2], ['60.00146426', '-131.76187062'])  # latitude first
        self.assertEqual(len(values), 2 * len(ring))

    def test_without_trailing_slash(self):
        self.assertEqual(self.get('/api/open511').json(), self.get('/api/open511/').json())

    def test_unknown_paths(self):
        for url in ('/api/open511/events/', '/api/open511/nope', '/api/open511/nope?format=kml'):
            response = self.client.get(url, HTTP_ORIGIN='https://example.com')
            self.assertEqual(response.status_code, 404, url)
            self.assertEqual(response.json()['error_code'], 1008, url)
            self.assertEqual(response['Access-Control-Allow-Origin'], '*')
