from rest_framework.negotiation import BaseContentNegotiation

from .constants import ERROR_INVALID_FORMAT, ERROR_NOT_FOUND, EVENT_FORMATS, RESOURCE_FORMATS
from .errors import Open511Error

XML_TYPES = {'application/xml', 'text/xml'}
JSON_TYPES = {'application/json'}


def accept_qualities(header):
    ''' The quality of JSON and of XML in an Accept header '''
    json_q = xml_q = 0.0
    for media_range in header.split(','):
        media_type, *params = [part.strip() for part in media_range.split(';')]
        quality = 1.0
        for param in params:
            key, _, value = param.partition('=')
            if key.strip() == 'q':
                try:
                    quality = float(value)
                except ValueError:
                    quality = 0.0

        media_type = media_type.lower()
        if media_type in XML_TYPES:
            xml_q = max(xml_q, quality)
        elif media_type in JSON_TYPES or media_type in ('*/*', 'application/*'):
            json_q = max(json_q, quality)

    return json_q, xml_q


class Open511ContentNegotiation(BaseContentNegotiation):
    '''
    ?format=json, ?format=xml or, on the event resources, ?format=kml picks the
    format, as in the original API, and any other value is an Open511 error.
    Without it, XML is returned when the Accept header prefers
    application/xml or text/xml, and JSON otherwise; never a 406.
    '''

    def select_renderer(self, request, renderers, format_suffix=None):
        by_format = {renderer.format: renderer for renderer in renderers}

        requested = request.query_params.get('format')
        if requested is not None:
            if requested in by_format:
                renderer = by_format[requested]
                return renderer, renderer.media_type

            serves_events = 'kml' in by_format
            if serves_events and requested == 'csv':
                # The original listed csv for events, but every csv request failed with this
                raise Open511Error('Error processing OP5 event data: See log for details.', ERROR_NOT_FOUND)

            formats = EVENT_FORMATS if serves_events else RESOURCE_FORMATS
            raise Open511Error(
                f"Invalid format requested.: Valid format values are {', '.join(repr(f) for f in formats)}",
                ERROR_INVALID_FORMAT,
            )

        json_q, xml_q = accept_qualities(request.META.get('HTTP_ACCEPT', ''))
        renderer = by_format['xml'] if xml_q > json_q else by_format['json']
        return renderer, renderer.media_type

    def select_parser(self, request, parsers):
        return parsers[0] if parsers else None
