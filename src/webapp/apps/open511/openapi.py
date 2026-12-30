'''
The OpenAPI document behind the API's documentation page (/help).

It's written by hand: the views take their parameters and build their
responses in ways a generator can't read. Values come from the constants the
API uses, examples are made by its own documents and renderers, and
tests/test_openapi.py checks real responses against the schemas here. The
introduction is docs/introduction.md.
'''
import functools
from pathlib import Path
from string import Template
from xml.dom import minidom

from apps.events.enums import EventSubtype

from . import documents
from .constants import (
    AREAS,
    BASE_PATH,
    DEFAULT_LIMIT,
    DOCUMENT_MAX_AGE,
    ERROR_INVALID_COORDINATES,
    ERROR_INVALID_FORMAT,
    ERROR_INVALID_VALUE,
    ERROR_NOT_FOUND,
    ERROR_TYPE_MISMATCH,
    EVENT_MAX_AGE,
    EVENT_SUBTYPES,
    EVENT_TYPES,
    JURISDICTION_EMAIL,
    JURISDICTION_ID,
    MAX_LIMIT,
    MAX_TOLERANCE,
    SEVERITIES,
    STATUS_ACTIVE,
    STATUS_ARCHIVED,
    STATUSES,
    VERSION,
    absolute_url,
    area_id,
    geonames_url,
    path,
    public_url,
)
from .filters import SITUATION_SUBTYPES
from .kml import Open511KMLRenderer
from .renderers import Open511XMLRenderer

INTRODUCTION_FILE = Path(__file__).parent / 'docs' / 'introduction.md'

LICENCE_NAME = 'Open Government Licence - British Columbia'
LICENCE_URL = 'https://www2.gov.bc.ca/gov/content?id=A519A56BC2BF44E4A008B33FCF527F61'
TERMS_URL = 'https://www2.gov.bc.ca/gov/content?id=D1EE0A405E584363B205CD4353E02C88'

JSON = 'application/json'
XML = Open511XMLRenderer.media_type
KML = Open511KMLRenderer.media_type

ERRORS = (
    (ERROR_INVALID_FORMAT, 'The `format` is not one the resource has', 400),
    (ERROR_TYPE_MISMATCH, 'A value is not of the expected type, such as a `limit` or `bbox` coordinate that is not a '
                          'number, or a `geography` that is not a point', 400),
    (ERROR_INVALID_COORDINATES, 'A `bbox` does not have four coordinates or is not a valid area, a `geography` is '
                                'outside the area covered, or `geography` has no `tolerance`', 400),
    (ERROR_INVALID_VALUE, 'A value is not allowed, such as an unknown `severity` or a `tolerance` that is not a '
                          'number, or a date is not valid', 400),
    (ERROR_NOT_FOUND, 'There is no such event or resource. Also returned, with status 400, for `format=csv` on events',
     404),
)

# The values RIDE gives its events, and what they mean here. The API accepts
# the rest of the Open511 values as filters, but no event has them
EVENT_TYPE_DESCRIPTIONS = {
    'CONSTRUCTION': 'planned events: road work, and special events such as fairs and sport events',
    'INCIDENT': 'accidents and other unexpected events',
    'ROAD_CONDITION': 'status of the road that might affect travellers',
}
SEVERITY_DESCRIPTIONS = {
    'MINOR': 'the event has limited impact on traffic, or no severity was recorded',
    'MAJOR': 'the event will have a significant impact on traffic, probably on a large scale',
}
SERVED_SUBTYPES = [
    subtype for subtype in EVENT_SUBTYPES
    if subtype in {*SITUATION_SUBTYPES.values(), EventSubtype.HAZARD.value, EventSubtype.PLANNED_EVENT.value}
]
UNUSED = 'The other Open511 values are accepted as filters, but no event has them.'
SUBTYPE_VALUES = (
    'Events have one of ' + ', '.join(f'`{subtype}`' for subtype in SERVED_SUBTYPES) + f'. {UNUSED}\n\n'
    'Road conditions have the subtype `HAZARD`. The condition itself, such as ice or snow, is in `description`; use '
    '`event_type=ROAD_CONDITION` to find them.'
)


def value_list(descriptions):
    ''' A Markdown list of the values RIDE uses, and a note about the others '''
    values = '\n'.join(f'- `{value}`: {description}' for value, description in descriptions.items())
    return f'{values}\n\n{UNUSED}'


@functools.cache
def introduction_template():
    return Template(INTRODUCTION_FILE.read_text(encoding='utf-8'))


def api_url():
    ''' Where consumers reach the API: OPEN511_PUBLIC_URL, or its path on the host serving this document '''
    origin, prefix = public_url()
    return origin + prefix if origin else BASE_PATH


def introduction():
    return introduction_template().substitute(
        api=api_url(),
        default_limit=DEFAULT_LIMIT,
        max_limit=MAX_LIMIT,
        event_max_age=EVENT_MAX_AGE,
        document_max_age=DOCUMENT_MAX_AGE,
        licence_url=LICENCE_URL,
        terms_url=TERMS_URL,
        error_rows='\n'.join(f'| {code} | {meaning} | {status} |' for code, meaning, status in ERRORS),
    )


# Schemas


def text(description, **extra):
    return {'type': 'string', 'description': description, **extra}


def obj(description, properties, optional=()):
    return {
        'type': 'object',
        'description': description,
        'required': [name for name in properties if name not in optional],
        'properties': properties,
    }


def array(items, description=None, **extra):
    schema = {'type': 'array', 'items': items, **extra}
    return {**schema, 'description': description} if description else schema


def ref(name):
    return {'$ref': f'#/components/schemas/{name}'}


POSITION = array({'type': 'number'}, 'Longitude, then latitude')


def schemas():
    return {
        'Event': obj('A road event', {
            'jurisdiction_url': text('Link to the jurisdiction publishing the event'),
            'url': text('Link to the event itself'),
            'id': text(f'A unique ID for the event: the jurisdiction, then its number, e.g. `{JURISDICTION_ID}/RIDE-100481`'),
            'headline': text('Title of the event. The same as `event_type`'),
            'status': text(
                f'Whether the event is still relevant. `{STATUS_ACTIVE}` covers both events that are ongoing and '
                f'events that are planned for the future. `{STATUS_ARCHIVED}` events are over or no longer valid',
                enum=[STATUS_ACTIVE, STATUS_ARCHIVED],
            ),
            'created': text('When the event was first recorded', format='date-time'),
            'updated': text('When the event last changed', format='date-time'),
            'description': text('Plain text description of the event, the reason for it and any other relevant '
                                'information for travellers'),
            '+ivr_message': text('Interactive Voice Response message: the description as it is read out by phone. '
                                 'The same text as `description`'),
            '+linear_reference_km': {'type': 'number', 'description': 'Always 0'},
            'schedule': obj('When the event is in effect', {
                'intervals': array(
                    text('Start and end in UTC, separated by a slash. The end is blank when none was recorded, even if '
                         'the event is now archived'),
                    example=['2026-07-14T21:44/'],
                ),
            }),
            'event_type': text(
                'Basic type of event:\n\n' + value_list(EVENT_TYPE_DESCRIPTIONS), enum=list(EVENT_TYPES),
            ),
            'event_subtypes': array(
                {'type': 'string', 'enum': list(EVENT_SUBTYPES)},
                f'More detail about the type of event. Holds one value, or none for some ferry events.\n\n{SUBTYPE_VALUES}',
            ),
            'severity': text(
                'Severity of the event:\n\n' + value_list(SEVERITY_DESCRIPTIONS), enum=list(SEVERITIES),
            ),
            'geography': {
                'description': 'Where the event is, as GeoJSON in JSON and GML in XML',
                'oneOf': [ref('Point'), ref('LineString')],
            },
            'roads': array(ref('Road'), 'The road affected by the event. Always one'),
            'areas': array(ref('EventArea'), 'The area the event is in. Always one, with a blank name and link when '
                                             'the event is in none'),
        }),
        'Point': obj('A single location', {
            'type': {'type': 'string', 'enum': ['Point']},
            'coordinates': POSITION,
        }),
        'LineString': obj('A stretch of road', {
            'type': {'type': 'string', 'enum': ['LineString']},
            'coordinates': array(POSITION),
        }),
        'Road': obj('A road affected by an event', {
            'name': text('Name of the road, or `Other Roads`'),
            'from': text('Full name of the road where the event starts, e.g. `Trans-Canada Highway` for Highway 1, or '
                         '`Other Roads` when none is recorded. It is not a place along the road: `description` and '
                         '`geography` have that'),
            'direction': text('Direction of travel affected', enum=['N', 'S', 'E', 'W', 'BOTH']),
            'state': text('Whether the road is closed', enum=['CLOSED', 'ALL_LANES_OPEN']),
            '+delay': text('Current delay to traffic. Left out when there is none', example='20 minutes'),
        }, optional=['+delay']),
        'EventArea': obj('The area an event is in', {
            'url': text('Link to information about the area at GeoNames'),
            'name': text('Name of the area'),
            'id': text('ID of the area, as in the areas resource'),
        }),
        'Area': obj('One of the areas events can be filtered by', {
            'url': text('Link to information about the area at GeoNames'),
            'name': text('Name of the area'),
            'id': text('ID of the area, for the `area_id` filter', enum=[area_id(number) for number, _, _ in AREAS]),
        }),
        'EventsPagination': obj('Links to the pages of a list of events', {
            'previous_url': text('Link to the previous page. Left out on the first page'),
            'offset': text('Number of events skipped, as a string'),
            'next_url': text('Link to the next page. Left out on the last page'),
        }, optional=['previous_url', 'next_url']),
        'Meta': obj('About the response', {
            'url': text('Link to this resource'),
            'up_url': text('Link to the resource above this one, relative to the root of the API. Blank for the root'),
            'version': text('Version of Open511', enum=[VERSION]),
        }, optional=['up_url']),
        'Events': obj('Events matching the filters', {
            'events': array(ref('Event')),
            'pagination': ref('EventsPagination'),
            'meta': ref('Meta'),
        }),
        'Areas': obj('Every area', {
            'areas': array(ref('Area')),
            'pagination': obj('Always the first and only page', {'offset': {'type': 'integer'}}),
            'meta': ref('Meta'),
        }),
        'Discovery': obj('What the API offers', {
            'jurisdictions': array(obj('A jurisdiction the API covers', {
                'id': text('ID of the jurisdiction'),
                'name': text('Full text name of the jurisdiction'),
                'url': text('Link to the jurisdiction resource'),
            })),
            'services': array(obj('A service the API supports', {
                'service_type_url': text('Identifies the type of service, events or areas. It is an identifier, not '
                                         'a page to visit'),
                'url': text('Link to the resource'),
            })),
            'meta': ref('Meta'),
        }),
        'Jurisdiction': obj('The jurisdiction publishing the data', {
            'jurisdictions': array(obj('A jurisdiction', {
                'id': text('Unique identifier for the jurisdiction'),
                'name': text('Full text name of the jurisdiction'),
                'url': text('Link to this resource'),
                'description': text('What the API covers'),
                'description_url': text('Link to this documentation'),
                'geography_url': text('Link to the boundaries of the jurisdiction'),
                'languages': array({'type': 'string'}, 'Languages the API supports'),
                'phone': text('Phone number to contact the people in charge of the data'),
                'license_url': text('Link to the licence covering the data'),
                'timezone': text('Time zone of the jurisdiction, used for its events'),
                'email': text('Email to contact the people in charge of the data'),
            })),
            'meta': ref('Meta'),
        }),
        'JurisdictionGeography': obj('The boundaries of the jurisdiction', {
            'geographies': array(obj('A GeoJSON polygon', {
                'type': {'type': 'string', 'enum': ['Polygon']},
                'coordinates': array(array(POSITION), 'The outer ring of the polygon, then any holes'),
            })),
            'meta': ref('Meta'),
        }),
        'Error': obj('Why a request failed', {
            'error': text('What was wrong'),
            'error_code': {'type': 'integer', 'enum': [code for code, _, _ in ERRORS],
                           'description': 'See the table of errors at the top of this page'},
        }),
    }


# Examples


def example_event(request):
    number, name, geonames_id = AREAS[2]
    event_id = f'{JURISDICTION_ID}/RIDE-100481'
    description = ('Rest area closed at Highway 1, Redgrave Rest Area. Starting 3:44 PM MDT on Tuesday July 14, 2026. '
                   'Last update: September 15th, 2026 at 9:06pm MDT.')
    return {
        'jurisdiction_url': absolute_url(request, path('jurisdiction')),
        'url': absolute_url(request, path(f'events/{event_id}')),
        'id': event_id,
        'headline': 'CONSTRUCTION',
        'status': STATUS_ACTIVE,
        'created': '2026-07-14T14:44:12-07:00',
        'updated': '2026-09-15T20:06:44-07:00',
        'description': description,
        '+ivr_message': description,
        '+linear_reference_km': 0,
        'schedule': {'intervals': ['2026-07-14T21:44/']},
        'event_type': 'CONSTRUCTION',
        'event_subtypes': ['HAZARD'],
        'severity': 'MINOR',
        'geography': {'type': 'Point', 'coordinates': [-117.28144803, 51.49118676]},
        'roads': [{
            'name': 'Highway 1',
            'from': 'Trans-Canada Highway',
            'direction': 'BOTH',
            'state': 'ALL_LANES_OPEN',
        }],
        'areas': [{'url': geonames_url(geonames_id), 'name': name, 'id': area_id(number)}],
    }


def example_events(request):
    return {
        'events': [example_event(request)],
        'pagination': {'offset': '0', 'next_url': f'{path("events")}?offset=1&limit=1'},
        'meta': documents.meta(path('events')),
    }


def example_event_detail(request):
    event = example_event(request)
    return {
        'events': [event],
        'pagination': {'offset': '0'},
        'meta': documents.meta(path(f'events/{event["id"]}'), path('events')),
    }


def example_geography():
    ''' The province boundary cut down to a triangle; the real one has thousands of points '''
    ring = [[-131.76187062, 60.00146426], [-120.0, 60.0], [-114.05, 49.0], [-131.76187062, 60.00146426]]
    return {
        **documents.jurisdiction_geography(),
        'geographies': [{'type': 'Polygon', 'coordinates': [ring]}],
    }


def as_xml(data, request):
    ''' `data` as the API writes it in XML, indented to be read '''
    xml = Open511XMLRenderer().render(data, renderer_context={'request': request})
    root = minidom.parseString(xml).documentElement
    return root.toprettyxml(indent='  ').strip()


def as_kml(data):
    return Open511KMLRenderer().render(data).decode().replace('\r\n', '\n')


# Operations


def content(schema, example, request, kml=False):
    types = {
        JSON: {'schema': ref(schema), 'example': example},
        # The schemas describe the JSON; the example shows how XML differs
        XML: {'schema': {'type': 'string'}, 'example': as_xml(example, request)},
    }
    if kml:
        types[KML] = {'schema': {'type': 'string'}, 'example': as_kml(example)}
    return types


def error(description, message, code, request):
    data = {'error': message, 'error_code': code}
    return {'description': description, 'content': content('Error', data, request)}


def format_parameter(formats):
    return {
        'name': 'format',
        'in': 'query',
        'description': 'The format of the response. JSON by default, or XML if the `Accept` header prefers it',
        'schema': {'type': 'string', 'enum': formats},
    }


def query(name, description, schema):
    return {'name': name, 'in': 'query', 'description': description, 'schema': schema}


def query_list(name, description, values=None):
    ''' A parameter taking comma separated values '''
    items = {'type': 'string', 'enum': values} if values else {'type': 'string'}
    return {**query(name, f'{description}\n\nTakes several values separated by commas, and matches any of them.',
                    array(items)), 'style': 'form', 'explode': False}


COMPARISON = ('An ISO 8601 date and time, after `>`, `>=`, `<` or `<=`, e.g. `>2026-01-01T12:00:00Z`. Without one of '
              'those the time must match exactly, to the second')


def event_parameters():
    ''' The parameters of /events, whose filters are in filters.py '''
    text_value = {'type': 'string'}
    area_list = '\n'.join(f'- `{area_id(number)}`: {name}' for number, name, _ in AREAS)
    return [
        format_parameter(['json', 'xml', 'kml']),
        query('limit', 'How many events to return',
              {'type': 'integer', 'minimum': 1, 'maximum': MAX_LIMIT, 'default': DEFAULT_LIMIT}),
        query('offset', 'How many events to skip', {'type': 'integer', 'minimum': 0, 'default': 0}),
        query('status', f'Events with this status. `{STATUSES[-1]}` returns both active and archived events, active '
                        'ones first', {'type': 'string', 'enum': list(STATUSES), 'default': STATUS_ACTIVE}),
        query_list('severity', 'Events with this severity:\n\n' + value_list(SEVERITY_DESCRIPTIONS), list(SEVERITIES)),
        query('jurisdiction', f'Events in this jurisdiction. `{JURISDICTION_ID}` is the only one', text_value),
        query_list('event_type', 'Events of this type:\n\n' + value_list(EVENT_TYPE_DESCRIPTIONS), list(EVENT_TYPES)),
        query_list('event_subtype', f'Events of this subtype. {SUBTYPE_VALUES}', list(EVENT_SUBTYPES)),
        query('created', f'Events first recorded at this time. {COMPARISON}', text_value),
        query('updated', f'Events last updated at this time. {COMPARISON}', text_value),
        query_list('road_name', 'Events on this road, e.g. `Highway 1`. Upper and lower case are the same'),
        query_list('area_id', f'Events in this area:\n\n{area_list}', [area_id(number) for number, _, _ in AREAS]),
        query('bbox', 'Events in or crossing a bounding box: minimum longitude, minimum latitude, maximum longitude and '
                      'maximum latitude, separated by commas, e.g. `-123.45,48.99,-122.45,49.49`', text_value),
        query('geography', 'Events near a point, with its latitude first, e.g. `POINT(49.315059 -123.138925)`. Must be '
                           'used with `tolerance`', text_value),
        query('tolerance', f'How far from `geography` to look, in metres. Anything over {MAX_TOLERANCE:,} is treated '
                           f'as {MAX_TOLERANCE:,}', {'type': 'number', 'minimum': 0}),
        query('in_effect_on', 'Events in effect at an ISO 8601 date and time, or at any time between two separated by '
                              'a comma, e.g. `2026-07-01T00:00,2026-07-31T23:59`. Only active events are searched, unless '
                              '`status` is given. An archived event with no recorded end counts as still in effect',
              text_value),
    ]


def operation(operation_id, tag, summary, description, parameters, responses):
    return {'get': {
        'operationId': operation_id,
        'tags': [tag],
        'summary': summary,
        'description': description,
        'parameters': parameters,
        'responses': responses,
    }}


def resource(operation_id, tag, summary, description, schema, example, request):
    ''' One of the resources that take no parameters but the format '''
    return operation(operation_id, tag, summary, description, [format_parameter(['json', 'xml'])], {
        '200': {'description': summary, 'content': content(schema, example, request)},
        '400': error('The format is not valid', "Invalid format requested.: Valid format values are 'xml', 'json'",
                     ERROR_INVALID_FORMAT, request),
    })


def paths(request):
    return {
        '/events': operation(
            'listEvents', 'Events', 'Road events',
            'Road events (accidents, construction, special events) matching the filters, if there are any. Active '
            'events come first, then in the order they were recorded.',
            event_parameters(), {
                '200': {'description': 'Events matching the filters',
                        'content': content('Events', example_events(request), request, kml=True)},
                '400': error('A parameter is not valid',
                             "Invalid parameter value: 'severity' value must be one of the pre-defined types.",
                             ERROR_INVALID_VALUE, request),
            },
        ),
        '/events/{jurisdiction}/{id}': operation(
            'getEvent', 'Events', 'One road event',
            'A single event by its ID, whether it is active or archived. It is returned as a list of one.', [
                format_parameter(['json', 'xml', 'kml']),
                {'name': 'jurisdiction', 'in': 'path', 'required': True,
                 'description': 'The part of the event ID before the slash',
                 'schema': {'type': 'string', 'enum': [JURISDICTION_ID]}},
                {'name': 'id', 'in': 'path', 'required': True,
                 'description': 'The part of the event ID after the slash, e.g. `RIDE-100481`',
                 'schema': {'type': 'string'}},
            ], {
                '200': {'description': 'The event',
                        'content': content('Events', example_event_detail(request), request, kml=True)},
                '400': error('The format is not valid',
                             "Invalid format requested.: Valid format values are 'xml', 'json', 'csv', 'kml'",
                             ERROR_INVALID_FORMAT, request),
                '404': error('There is no such event', f"Event not found: '{JURISDICTION_ID}/RIDE-1'",
                             ERROR_NOT_FOUND, request),
            },
        ),
        '/': resource(
            'getDiscovery', 'Discovery', 'The root of the API',
            'The root (or discovery) resource is the single entry point of an Open511 API. By following links from '
            'it, clients can find all the other resources.',
            'Discovery', documents.discovery(), request,
        ),
        '/jurisdiction': resource(
            'getJurisdiction', 'Jurisdiction', 'The jurisdiction publishing the data',
            'The government entity publishing Open511 data, and how to contact it.',
            'Jurisdiction', documents.jurisdiction(), request,
        ),
        '/jurisdictiongeography': resource(
            'getJurisdictionGeography', 'Jurisdiction geography', 'The boundaries of the jurisdiction',
            'The boundaries of British Columbia. This is a separate resource because of its size, about 180 kB.',
            'JurisdictionGeography', example_geography(), request,
        ),
        '/areas': resource(
            'listAreas', 'Areas', 'The areas events can be filtered by',
            f'The {len(AREAS)} districts of British Columbia. Their IDs are the values of the `area_id` filter.',
            'Areas', documents.areas(), request,
        ),
    }


def document(request=None):
    return {
        'openapi': '3.0.3',
        'info': {
            'title': 'DriveBC Open511 API',
            'version': VERSION,
            'description': introduction(),
            'termsOfService': TERMS_URL,
            'contact': {'name': 'DriveBC', 'email': JURISDICTION_EMAIL},
            'license': {'name': LICENCE_NAME, 'url': LICENCE_URL},
        },
        'servers': [{'url': api_url()}],
        'tags': [
            {'name': 'Events', 'description': 'Road events, the only resource that changes from minute to minute'},
            {'name': 'Discovery', 'description': 'Links to the other resources'},
            {'name': 'Jurisdiction', 'description': 'Who publishes the data'},
            {'name': 'Jurisdiction geography', 'description': 'The area the API covers'},
            {'name': 'Areas', 'description': 'Districts events can be filtered by'},
        ],
        'paths': paths(request),
        'components': {'schemas': schemas()},
    }
