'''
Open511 XML, built from the same documents the JSON responses use.

In XML, `*url` fields become <link rel="..."> elements, lists become a plural
wrapper holding singular elements, `+` extension fields move into the DriveBC
extensions namespace, and geography becomes GML with latitude first.
'''
import functools
import json
import re
from xml.sax.saxutils import escape, quoteattr

from rest_framework.renderers import BaseRenderer, JSONRenderer

from . import documents
from .constants import (
    BASE_PATH,
    EXTENSIONS_NAMESPACE,
    GML_NAMESPACE,
    GML_SRS_NAME,
    LANGUAGE,
    ROAD_EXTENSIONS_NAMESPACE,
    VERSION,
)


# Characters XML 1.0 can't contain: control characters other than tab, line
# feed and carriage return (e.g. pasted into event text), lone surrogates, and
# U+FFFE and U+FFFF. Everything above U+FFFF is allowed.
ILLEGAL_XML_CHARACTERS = re.compile(r'[\x00-\x08\x0b\x0c\x0e-\x1f\ud800-\udfff\ufffe\uffff]')


def clean(value):
    return ILLEGAL_XML_CHARACTERS.sub('', str(value))


def element(tag, value=None, namespace=None):
    attributes = f' xmlns={quoteattr(namespace)}' if namespace else ''
    if value is None or value == '':
        return f'<{tag}{attributes}/>'

    return f'<{tag}{attributes}>{escape(clean(value))}</{tag}>'


def extension(tag, value):
    return element(tag, value, EXTENSIONS_NAMESPACE)


def link(rel, href):
    return f'<link rel={quoteattr(rel)} href={quoteattr(clean(href or ""))}/>'


def number(value):
    ''' Shortest form of a coordinate; whole numbers without a decimal point, as in JSON '''
    value = float(value)
    return str(int(value)) if value.is_integer() else repr(value)


def positions(coordinates):
    ''' GML positions: latitude then longitude '''
    return ' '.join(f'{number(lat)} {number(lon)}' for lon, lat in coordinates)


def gml(geometry):
    kind = geometry.get('type')
    coordinates = geometry.get('coordinates') or []
    srs = f'srsName={quoteattr(GML_SRS_NAME)}'

    if kind == 'Point':
        if not coordinates:
            return ''
        return f'<gml:Point {srs}><gml:pos>{positions([coordinates])}</gml:pos></gml:Point>'

    if kind == 'LineString':
        return f'<gml:LineString {srs}><gml:posList>{positions(coordinates)}</gml:posList></gml:LineString>'

    if kind == 'Polygon':
        exterior, *interiors = coordinates
        rings = [f'<gml:exterior><gml:LinearRing><gml:posList>{positions(exterior)}</gml:posList>'
                 '</gml:LinearRing></gml:exterior>']
        rings += [f'<gml:interior><gml:LinearRing><gml:posList>{positions(ring)}</gml:posList>'
                  '</gml:LinearRing></gml:interior>' for ring in interiors]
        return f'<gml:Polygon {srs}>{"".join(rings)}</gml:Polygon>'

    return ''


def event_xml(event):
    parts = [
        element('id', event['id']),
        element('headline', event['headline']),
        element('description', event['description']),
        extension('ivr_message', event['+ivr_message']),
        element('linear_reference_km', event['+linear_reference_km']),
        element('severity', event['severity']),
        element('status', event['status']),
        element('created', event['created']),
        element('updated', event['updated']),
        link('jurisdiction', event['jurisdiction_url']),
        link('self', event['url']),
        element('event_type', event['event_type']),
        '<event_subtypes>' + ''.join(element('event_subtype', s) for s in event['event_subtypes']) + '</event_subtypes>',
        '<schedule><intervals>'
        + ''.join(element('interval', i) for i in event['schedule']['intervals'])
        + '</intervals></schedule>',
        '<roads>' + ''.join(road_xml(road) for road in event['roads']) + '</roads>',
        '<areas>' + ''.join(area_xml(area) for area in event['areas']) + '</areas>',
        f'<geography>{gml(event["geography"])}</geography>',
    ]
    return '<event>' + ''.join(parts) + '</event>'


def road_xml(road):
    parts = [
        element('name', road.get('name')),
        element('from', road.get('from')),
        element('direction', road.get('direction')),
        element('state', road.get('state')),
    ]
    if road.get('+delay'):
        parts.append(element('delay', road['+delay'], ROAD_EXTENSIONS_NAMESPACE))

    return '<road>' + ''.join(parts) + '</road>'


def area_xml(area):
    return '<area>' + link('self', area['url']) + element('id', area['id']) + element('name', area['name']) + '</area>'


def pagination_xml(pagination):
    parts = [element('offset', pagination['offset'])]
    if pagination.get('previous_url'):
        parts.append(link('prev', pagination['previous_url']))
    if pagination.get('next_url'):
        parts.append(link('next', pagination['next_url']))

    return '<pagination>' + ''.join(parts) + '</pagination>'


def meta_links(meta, up_first=False):
    links = [link('self', meta.get('url'))]
    if 'up_url' in meta:
        links.append(link('up', meta['up_url']))

    # The original API put the up link first in event lists only
    return ''.join(reversed(links) if up_first else links)


def events_body(data):
    return ('<events>' + ''.join(event_xml(event) for event in data['events']) + '</events>'
            + pagination_xml(data['pagination']) + meta_links(data['meta'], up_first=True))


def areas_body(data):
    areas = ''.join(
        '<area>' + element('name', a['name']) + element('id', a['id']) + link('self', a['url']) + '</area>'
        for a in data['areas']
    )
    return '<areas>' + areas + '</areas>' + pagination_xml(data['pagination']) + meta_links(data['meta'])


def discovery_body(data):
    jurisdictions = ''.join(
        '<jurisdiction>' + element('id', j['id']) + element('name', j['name']) + link('self', j['url'])
        + '</jurisdiction>'
        for j in data['jurisdictions']
    )
    services = ''.join(
        '<service>' + link('self', s['url']) + link('service_type', s['service_type_url']) + '</service>'
        for s in data['services']
    )
    return (f'<jurisdictions>{jurisdictions}</jurisdictions><services>{services}</services>'
            + meta_links(data['meta']))


def jurisdiction_body(data):
    jurisdictions = ''.join(
        '<jurisdiction>'
        + link('self', j['url'])
        + element('id', j['id'])
        + element('name', j['name'])
        + element('email', j['email'])
        + element('phone', j['phone'])
        + element('description', j['description'])
        + link('description', j['description_url'])
        + element('timezone', j['timezone'])
        + link('geography', j['geography_url'])
        + link('license', j['license_url'])
        + '<languages>' + ''.join(element('language', lang) for lang in j['languages']) + '</languages>'
        + extension('emergency_message', j['+emergency_message'])
        + extension('ivr_message', j['+ivr_message'])
        + '</jurisdiction>'
        for j in data['jurisdictions']
    )
    return f'<jurisdictions>{jurisdictions}</jurisdictions>' + meta_links(data['meta'])


@functools.cache
def province_geographies_xml():
    ''' The province boundary as GML, built once '''
    return geographies_xml(documents.geographies())


def geographies_xml(geographies):
    return '<geographies>' + ''.join(f'<geography>{gml(g)}</geography>' for g in geographies) + '</geographies>'


def geographies_body(data):
    if data['geographies'] is documents.geographies():
        body = province_geographies_xml()
    else:
        body = geographies_xml(data['geographies'])

    return body + meta_links(data['meta'])


def error_body(data):
    return element('error', data['error']) + element('error_code', data['error_code'])


# The body builder for each kind of document, by the key that identifies it
DOCUMENT_BODIES = (
    ('error', error_body),
    ('events', events_body),
    ('areas', areas_body),
    ('geographies', geographies_body),
    ('services', discovery_body),
    ('jurisdictions', jurisdiction_body),
)


def document_body(data):
    for key, body in DOCUMENT_BODIES:
        if key in data:
            return body(data)

    # e.g. DRF's own errors, such as a method not allowed
    return element('error', data.get('detail', '') if isinstance(data, dict) else data)


class Open511JSONRenderer(JSONRenderer):
    '''
    Compact JSON with non-ASCII text escaped, and errors indented by four
    spaces, as the original API wrote them
    '''
    ensure_ascii = True

    def render(self, data, accepted_media_type=None, renderer_context=None):
        if isinstance(data, dict) and 'error' in data and 'error_code' in data:
            return json.dumps(data, indent=4).encode()

        return super().render(data, accepted_media_type, renderer_context)


class Open511XMLRenderer(BaseRenderer):
    media_type = 'application/xml'
    format = 'xml'
    charset = 'utf-8'

    def render(self, data, accepted_media_type=None, renderer_context=None):
        if data is None:
            return b''

        request = (renderer_context or {}).get('request')
        # The API root, as the original's was, so an empty href (the up link of a
        # top level resource) resolves to the discovery document
        base = request.build_absolute_uri(BASE_PATH) if request else ''
        uses_gml = 'events' in data or 'geographies' in data

        body = document_body(data)
        namespaces = f' xmlns:gml={quoteattr(GML_NAMESPACE)}' if uses_gml else ''
        if 'error' in data:
            # The original's error documents had no base or language
            root = f'<open511 version={quoteattr(VERSION)}>'
        else:
            root = (f'<open511{namespaces} xml:base={quoteattr(base)} xml:lang={quoteattr(LANGUAGE)}'
                    f' version={quoteattr(VERSION)}>')
        return (root + body + '</open511>').encode(self.charset)
