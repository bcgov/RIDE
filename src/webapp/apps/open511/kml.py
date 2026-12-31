'''
Open511 events as KML (?format=kml), laid out as the original API wrote it:
CRLF line endings, one "DriveBC" document with an "Active Events" folder, and
a placemark per event, with its text in CDATA sections. As there, only the
event resources offer KML, and it has no pagination or meta.
'''
from html import escape

from rest_framework.renderers import BaseRenderer

from .renderers import clean, number

CRLF = '\r\n'

HEADER = CRLF.join([
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<kml xmlns="http://www.opengis.net/kml/2.2" xmlns:gx="http://www.google.com/kml/ext/2.2">',
    '<Document id="driveBC">',
    '<name>', '<![CDATA[', 'DriveBC', ']]>', '</name>',
    '<visibility>1</visibility>',
    '<Style id="active">',
    '<IconStyle>',
    '<hotSpot x="19" y="0" xunits="pixels" yunits="pixels" />',
    '<colorMode>normal</colorMode>',
    '<scale>1</scale>',
    '<Icon>',
    '<href>http://drivebc.ca/images/map/cone.png</href>',
    '</Icon>',
    '</IconStyle>',
    '</Style>',
    '<Folder>',
    '<name>', '<![CDATA[', 'Active Events', ']]>', '</name>',
    '<visibility>1</visibility>',
]) + CRLF

FOOTER = '  ' + CRLF + CRLF.join(['</Folder>', '</Document>', '</kml>'])

GEOMETRY_SETTINGS = [
    '<tessellate>1</tessellate>',
    '<extrude>0</extrude>',
    '<altitudeMode>clampToGround</altitudeMode>',
]


def cdata(text):
    ''' Lines of a CDATA section; a ]]> in the text is split across two sections '''
    return ['<![CDATA[', clean(text).replace(']]>', ']]]]><![CDATA[>'), ']]>']


def point(coordinates):
    lon, lat = coordinates[:2]
    return f'{number(lon)},{number(lat)}'


def geometry_lines(geography):
    kind = geography.get('type')
    coordinates = geography.get('coordinates') or []
    if not coordinates:
        return []

    if kind == 'Point':
        return ['<Point>', *GEOMETRY_SETTINGS, f'<coordinates>{point(coordinates)}, 0', '</coordinates>', '</Point>']

    if kind == 'LineString':
        text = ' '.join(point(c) for c in coordinates)
        return ['<LineString>', *GEOMETRY_SETTINGS, f'<coordinates>{text}', '</coordinates>', '</LineString>']

    if kind == 'Polygon':
        # Not seen from the original API; written in the same style
        rings = []
        for i, ring in enumerate(coordinates):
            boundary = 'outerBoundaryIs' if i == 0 else 'innerBoundaryIs'
            text = ' '.join(point(c) for c in ring)
            rings += [f'<{boundary}>', '<LinearRing>', f'<coordinates>{text}', '</coordinates>',
                      '</LinearRing>', f'</{boundary}>']
        return ['<Polygon>', *GEOMETRY_SETTINGS, *rings, '</Polygon>']

    return []


def placemark(event):
    details = [
        ('ID', event['id']),
        ('Headline', event['headline']),
        ('Description', event['description']),
        ('Severity', event['severity']),
        ('Status', event['status']),
        ('Created', event['created']),
        ('Updated', event['updated']),
    ]
    # The description is HTML: escape event text (staff enter some of it) so
    # it can't add markup, such as a script, to a viewer's balloon
    summary = CRLF.join(
        ['<ul>'] + [f'    <li><b>{label}</b> - {escape(str(value), quote=False)}</li>' for label, value in details] + ['</ul>']
    )
    lines = [
        '<name>', *cdata(event['event_type']), '</name>',
        '<description>', *cdata(summary), '</description>',
        '<visibility>1</visibility>',
        '<styleUrl>#active</styleUrl>',
        '<TimeStamp>', f'<when>{clean(event["created"])}</when>', '</TimeStamp>',
        *geometry_lines(event['geography']),
    ]
    return '<Placemark>' + CRLF + CRLF.join(lines) + CRLF + '</Placemark>'


def events_kml(events):
    return HEADER + ''.join(placemark(event) for event in events) + FOOTER


class Open511KMLRenderer(BaseRenderer):
    # The original served KML as text/html; a KML type keeps staff-entered
    # event text from being rendered as a page on RIDE's origin
    media_type = 'application/vnd.google-earth.kml+xml'
    format = 'kml'
    charset = 'utf-8'

    def render(self, data, accepted_media_type=None, renderer_context=None):
        if data is None:
            return b''

        return events_kml(data.get('events', [])).encode(self.charset)
