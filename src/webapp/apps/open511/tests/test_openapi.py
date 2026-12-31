'''
The documentation page and the OpenAPI document behind it. Real responses are
checked against the document's schemas, so a change to one fails here until
the other follows.
'''
import json
import re
import xml.etree.ElementTree as ET
from datetime import datetime, timezone
from unittest.mock import patch

from django.test import TestCase, override_settings

from apps.events.enums import EventType, Situation
from apps.events.models import Event
from apps.events.open511 import EVENT_TYPE_MAP, SEVERITY_MAP, get_event_subtypes
from apps.open511 import filters, help_page, openapi, urls
from apps.open511.constants import (
    AREAS_BY_ID,
    DEFAULT_LIMIT,
    EVENT_SUBTYPES,
    EVENT_TYPES,
    SEVERITIES,
    STATUS_ACTIVE,
    STATUSES,
)

from .helpers import PLANNED_EVENT, closed_impact, line_geometry, make_event

API = '/api/open511'
KAMLOOPS = (-120.33, 50.67)
WILLIAMS_LAKE = (-122.14, 52.13)
TYPES = {'object': dict, 'array': list, 'string': str, 'integer': int, 'number': (int, float)}


def problems(value, schema, schemas, at='response'):
    '''
    How `value` differs from `schema`, for the parts of JSON Schema the
    document uses. Stricter than JSON Schema: fields it doesn't name are a
    problem too.
    '''
    if '$ref' in schema:
        return problems(value, schemas[schema['$ref'].rsplit('/', 1)[1]], schemas, at)

    if 'oneOf' in schema:
        found = [problems(value, option, schemas, at) for option in schema['oneOf']]
        return [] if any(not option for option in found) else [f'{at}: matches no option', *found]

    # Python counts True as an integer; no field is a boolean
    if isinstance(value, bool) or not isinstance(value, TYPES[schema['type']]):
        return [f'{at}: {value!r} is not a {schema["type"]}']

    if 'enum' in schema and value not in schema['enum']:
        return [f'{at}: {value!r} is not one of {schema["enum"]}']

    if schema.get('format') == 'date-time' and datetime.fromisoformat(value).tzinfo is None:
        return [f'{at}: {value!r} has no offset']

    if schema['type'] == 'array':
        return [p for i, item in enumerate(value) for p in problems(item, schema['items'], schemas, f'{at}[{i}]')]

    if schema['type'] == 'object':
        found = [f'{at}: {name} is missing' for name in schema['required'] if name not in value]
        found += [f'{at}: {name} is not documented' for name in value if name not in schema['properties']]
        for name, item in value.items():
            if name in schema['properties']:
                found += problems(item, schema['properties'][name], schemas, f'{at}.{name}')
        return found

    return []


@patch('config.settings.django.SHOW_DEBUG_TOOLBAR', False)
class TestOpenAPI(TestCase):
    def document(self):
        response = self.client.get(f'{API}/openapi.json')
        self.assertEqual(response.status_code, 200)
        return response.json()

    def assert_matches(self, url, path, http_status=200):
        ''' The response to `url` is as the document says for `path` '''
        document = self.document()
        response = self.client.get(f'{API}{url}')
        self.assertEqual(response.status_code, http_status, url)
        documented = document['paths'][path]['get']['responses'][str(http_status)]
        schema = documented['content']['application/json']['schema']
        self.assertEqual(problems(response.json(), schema, document['components']['schemas']), [], url)
        return response.json()

    def test_events(self):
        make_event()
        make_event(event_type=PLANNED_EVENT, situation=12, severity='Major', status='Inactive',
                   impacts=[{'id': closed_impact().id}], delay_amount=20, delay_unit='minutes', direction='Northbound',
                   geometry=line_geometry(WILLIAMS_LAKE, KAMLOOPS), end_time=datetime(2027, 1, 1, tzinfo=timezone.utc))
        make_event(event_type=EventType.ROAD_CONDITION, severity=None)
        blank = make_event(service_area=None, situation=filters.NO_SUBTYPE_SITUATIONS[0])

        served = self.assert_matches('/events?status=ALL', '/events')['events']
        # Every variation the document describes was among them
        self.assertEqual({e['geography']['type'] for e in served}, {'Point', 'LineString'})
        self.assertEqual({e['roads'][0]['state'] for e in served}, {'CLOSED', 'ALL_LANES_OPEN'})
        self.assertTrue(any('+delay' in e['roads'][0] for e in served))
        self.assertIn([], [e['event_subtypes'] for e in served])
        self.assertIn('', [e['areas'][0]['name'] for e in served])

        # A middle page, with links both ways
        pagination = self.assert_matches('/events?status=ALL&limit=1&offset=1', '/events')['pagination']
        self.assertEqual(set(pagination), {'previous_url', 'offset', 'next_url'})
        self.assert_matches(f'/events/drivebc.ca/{blank.id}', '/events/{jurisdiction}/{id}')

    def test_other_resources(self):
        for path in ('/', '/jurisdiction', '/jurisdictiongeography', '/areas'):
            self.assert_matches(path, path)

    def test_errors(self):
        for url, path, http_status in (
            ('/events?severity=BAD', '/events', 400),
            ('/events?format=nope', '/events', 400),
            ('/events?format=csv', '/events', 400),
            ('/events?limit=x', '/events', 400),
            ('/events?bbox=1', '/events', 400),
            ('/events/drivebc.ca/RIDE-1', '/events/{jurisdiction}/{id}', 404),
            ('/areas?format=kml', '/areas', 400),
        ):
            self.assert_matches(url, path, http_status)

    def test_every_resource_documented(self):
        routes = {re.sub(r'<str:(\w+)>', r'{\1}', f'/{url.pattern}') for url in urls.urlpatterns if url.name}
        self.assertEqual(set(self.document()['paths']), routes - {'/help', '/openapi.json'})

    def test_parameters_exist(self):
        ''' Every documented filter is one the API checks, with every value it takes '''
        parameters = {p['name']: p for p in self.document()['paths']['/events']['get']['parameters']}
        bad = {'created': 'x', 'updated': 'x', 'in_effect_on': 'x', 'bbox': 'x', 'geography': 'x', 'area_id': 'x',
               'severity': 'x', 'event_type': 'x', 'event_subtype': 'x', 'status': 'x', 'format': 'x', 'limit': 'x',
               'offset': 'x', 'jurisdiction': 'X'}
        # Any road name is valid, and tolerance is only read with geography
        self.assertEqual(set(parameters), {*bad, 'road_name', 'tolerance'})
        for name, value in bad.items():
            self.assertEqual(self.client.get(f'{API}/events', {name: value}).status_code, 400, name)

        for name, values in (('severity', SEVERITIES), ('event_type', EVENT_TYPES), ('event_subtype', EVENT_SUBTYPES)):
            self.assertEqual(parameters[name]['schema']['items']['enum'], list(values))
            self.assertEqual(self.client.get(f'{API}/events', {name: ','.join(values)}).status_code, 200, name)
        self.assertEqual(parameters['status']['schema']['enum'], list(STATUSES))
        self.assertEqual(parameters['area_id']['schema']['items']['enum'], list(AREAS_BY_ID))

    def test_formats(self):
        ''' The formats documented for each resource are the ones it has '''
        event = make_event()
        for path, item in self.document()['paths'].items():
            url = path.format(jurisdiction='drivebc.ca', id=event.id)
            formats = next(p for p in item['get']['parameters'] if p['name'] == 'format')['schema']['enum']
            for value in ('json', 'xml', 'kml', 'csv'):
                response = self.client.get(f'{API}{url}', {'format': value})
                self.assertEqual(response.status_code, 200 if value in formats else 400, (url, value))

    def test_values_described(self):
        ''' The values described as RIDE's are the ones its events are served with '''
        self.assertEqual(set(openapi.EVENT_TYPE_DESCRIPTIONS), set(EVENT_TYPE_MAP.values()))
        self.assertEqual(set(openapi.SEVERITY_DESCRIPTIONS), set(SEVERITY_MAP.values()) & set(SEVERITIES))
        for situation in Situation.values:
            for event_type in EVENT_TYPE_MAP:
                served = get_event_subtypes(Event(situation=situation, event_type=event_type))[:1]
                self.assertLessEqual(set(served), set(openapi.SERVED_SUBTYPES), (situation, event_type))

    def test_defaults(self):
        ''' The defaults, which Swagger UI fills in, change nothing '''
        make_event()
        make_event(status='Inactive')
        parameters = self.document()['paths']['/events']['get']['parameters']
        defaults = {p['name']: p['schema']['default'] for p in parameters if 'default' in p['schema']}
        self.assertEqual(defaults, {'limit': DEFAULT_LIMIT, 'offset': 0, 'status': STATUS_ACTIVE})
        self.assertEqual(self.client.get(f'{API}/events', defaults).json(), self.client.get(f'{API}/events').json())

    def test_examples(self):
        document = self.document()
        schemas = document['components']['schemas']
        for path, item in document['paths'].items():
            for code, response in item['get']['responses'].items():
                content = response['content']
                example = content['application/json']['example']
                self.assertEqual(problems(example, content['application/json']['schema'], schemas), [], (path, code))
                self.assertEqual(ET.fromstring(content['application/xml']['example']).tag, 'open511')

    def test_introduction_links_work(self):
        introduction = self.document()['info']['description']
        self.assertNotIn('$', introduction)
        links = re.findall(rf'\]\(({API}[^)]*)\)', introduction)
        self.assertGreater(len(links), 14)
        for link in links:
            self.assertEqual(self.client.get(link).status_code, 200, link)

    def test_document_headers(self):
        for url in (f'{API}/openapi.json', f'{API}/openapi.json?format=xml'):
            response = self.client.get(url, HTTP_ACCEPT='application/xml')
            self.assertEqual(response['Content-Type'], 'application/json', url)
            self.assertEqual(response['Access-Control-Allow-Origin'], '*')
            self.assertEqual(response['Cache-Control'], 'public, max-age=3600')

    def test_server(self):
        self.assertEqual(self.document()['servers'], [{'url': API}])
        for public, prefix in (('https://gateway.example', ''), ('https://gateway.example/open511', '/open511')):
            with override_settings(OPEN511_PUBLIC_URL=public):
                document = self.document()
                self.assertEqual(document['servers'], [{'url': public}])
                self.assertIn(f']({public}/events?status=ACTIVE)', document['info']['description'])
                # Nothing still points at RIDE's own path
                self.assertNotIn(f'{API}/', json.dumps(document))
                example = document['paths']['/events']['get']['responses']['200']['content']['application/json']['example']
                self.assertTrue(example['events'][0]['url'].startswith(f'{public}/events/'))
                self.assertEqual(example['meta']['url'], f'{prefix}/events')


@patch('config.settings.django.SHOW_DEBUG_TOOLBAR', False)
class TestHelpPage(TestCase):
    def test_page(self):
        # Where the jurisdiction resource says the documentation is
        url = self.client.get(f'{API}/jurisdiction').json()['jurisdictions'][0]['description_url']
        response = self.client.get(url)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response['Content-Type'], 'text/html')
        self.assertEqual(response['Cache-Control'], 'public, max-age=3600')
        self.assertNotIn('Vary', response)

        page = response.getvalue().decode()
        self.assertIn('<meta charset="utf-8">', page)
        # The Content-Security-Policy for the page blocks inline scripts
        self.assertNotRegex(page, r'<script(?![^>]*\bsrc=)')
        # Everything it loads is served here, at a path that works behind a gateway
        links = re.findall(r'(?:src|href)="([^"]+)"', page)
        self.assertEqual({link.removeprefix('help/') for link in links}, {*help_page.ASSETS, 'openapi.json'})
        for link in links:
            self.assertEqual(self.client.get(f'{API}/{link}').status_code, 200, link)

    def test_assets(self):
        types = {'.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png'}
        for name, file in help_page.ASSETS.items():
            response = self.client.get(f'{API}/help/{name}')
            self.assertEqual(response['Content-Type'], types[file.suffix], name)
            self.assertEqual(response['Cache-Control'], 'public, max-age=3600')
            self.assertEqual(response.getvalue(), file.read_bytes(), name)

            # Not sent again to a browser that has it
            again = self.client.get(f'{API}/help/{name}', HTTP_IF_MODIFIED_SINCE=response['Last-Modified'])
            self.assertEqual(again.status_code, 304, name)

    def test_other_files_not_served(self):
        for name in ('', 'help.html', 'introduction.md', 'swagger-ui-bundle.js.map', '../openapi.py', 'help.jsx'):
            response = self.client.get(f'{API}/help/{name}')
            self.assertEqual(response.status_code, 404, name)

    def test_read_only(self):
        self.assertEqual(self.client.post(f'{API}/help').status_code, 405)
