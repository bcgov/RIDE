from urllib.parse import urlencode

from django.utils.cache import patch_vary_headers
from rest_framework.permissions import AllowAny
from rest_framework.response import Response
from rest_framework.views import APIView

from apps.events.models import ID_PLACEHOLDER_NOTE, Event, TrafficImpact

from . import documents, openapi
from .constants import BASE_PATH, DOCUMENT_MAX_AGE, ERROR_MAX_AGE, ERROR_NOT_FOUND, EVENT_MAX_AGE, JURISDICTION_ID, path, public_url
from .errors import Open511Error
from .filters import EXCLUDED_EVENT_TYPES, filter_events, page, parse_pagination
from .negotiation import Open511ContentNegotiation
from .kml import Open511KMLRenderer
from .renderers import Open511JSONRenderer, Open511XMLRenderer
from .serializers import Open511EventSerializer, event_path


def published_events():
    ''' The latest approved version of every event of the kinds RIDE published to Open511 '''
    return Event.current.exclude(
        event_type__in=EXCLUDED_EVENT_TYPES,
    ).exclude(
        # Placeholders the admin creates to advance the id sequence
        additional=ID_PLACEHOLDER_NOTE,
    ).select_related(
        'segment__route',
        'service_area__parent',
        # read by the IVR text fallback for road conditions without a segment
        'chainup',
    ).defer(
        'meta',
        'polygon',
        'description',
        'segment__geometry',
        'chainup__geometry',
        'service_area__geometry',
        'service_area__segments',
        'service_area__routes',
        'service_area__parent__geometry',
        'service_area__parent__segments',
        'service_area__parent__routes',
    )


class Open511View(APIView):
    '''
    Public, read only Open511 resource. JSON by default; XML with ?format=xml
    or an Accept: application/xml header.
    '''

    permission_classes = [AllowAny]
    authentication_classes = []
    renderer_classes = [Open511JSONRenderer, Open511XMLRenderer]
    content_negotiation_class = Open511ContentNegotiation
    http_method_names = ['get', 'head', 'options']
    # Seconds a cache may keep a successful response (see constants)
    max_age = DOCUMENT_MAX_AGE

    def perform_content_negotiation(self, request, force=False):
        # A CORS preflight must succeed whatever format the URL asks for:
        # browsers hide any error from the page
        return super().perform_content_negotiation(request, force=force or request.method == 'OPTIONS')

    def handle_exception(self, exc):
        # As in the original API, errors are never KML: they fall back to JSON
        if getattr(getattr(self.request, 'accepted_renderer', None), 'format', None) == 'kml':
            self.request.accepted_renderer = Open511JSONRenderer()
            self.request.accepted_media_type = Open511JSONRenderer.media_type

        if isinstance(exc, Open511Error):
            return Response(exc.as_data(), status=exc.http_status)

        return super().handle_exception(exc)

    def options(self, request, *args, **kwargs):
        # CORS preflight; django-cors-headers leaves these paths to the view
        # (CORS_URLS_REGEX) so any origin is allowed
        return Response()

    def finalize_response(self, request, response, *args, **kwargs):
        response = super().finalize_response(request, response, *args, **kwargs)
        response['Access-Control-Allow-Origin'] = '*'
        response['Access-Control-Allow-Methods'] = 'GET, OPTIONS'
        if request.method == 'OPTIONS':
            requested_headers = request.META.get('HTTP_ACCESS_CONTROL_REQUEST_HEADERS')
            if requested_headers:
                response['Access-Control-Allow-Headers'] = requested_headers
            response['Access-Control-Max-Age'] = '86400'
            # The answer echoes the request's headers: browsers keep it
            # (Max-Age), shared caches must not
            patch_vary_headers(response, ['Access-Control-Request-Headers'])
            response['Cache-Control'] = 'no-store'
        elif response.status_code == 200:
            response['Cache-Control'] = f'public, max-age={self.max_age}'
        else:
            # Bad parameters and unknown events, briefly: an event can be
            # published moments later
            response['Cache-Control'] = f'public, max-age={ERROR_MAX_AGE}'
        return response

    def serializer_context(self):
        return {
            'request': self.request,
            'closed_impact_ids': {
                str(impact_id) for impact_id in TrafficImpact.objects.filter(closed=True).values_list('id', flat=True)
            },
        }


class Discovery(Open511View):
    def get(self, request):
        return Response(documents.discovery())


class Jurisdiction(Open511View):
    def get(self, request):
        return Response(documents.jurisdiction())


class JurisdictionGeography(Open511View):
    def get(self, request):
        return Response(documents.jurisdiction_geography())


class Areas(Open511View):
    def get(self, request):
        return Response(documents.areas())


class OpenAPI(Open511View):
    ''' The API's OpenAPI document, always JSON '''

    renderer_classes = [Open511JSONRenderer]

    def perform_content_negotiation(self, request, force=False):
        return super().perform_content_negotiation(request, force=True)

    def get(self, request):
        return Response(openapi.document(request))


class NotFound(Open511View):
    ''' Any other path under the API, answered as an Open511 error with CORS headers '''

    def perform_content_negotiation(self, request, force=False):
        # Not found whatever format was asked for
        return super().perform_content_negotiation(request, force=True)

    def get(self, request, *args, **kwargs):
        # The path as the consumer requested it, which may not start with BASE_PATH
        requested = public_url()[1] + request.path.removeprefix(BASE_PATH)
        raise Open511Error(f"Resource not found: '{requested}'", ERROR_NOT_FOUND, 404)


EVENT_ORDER = ('status', 'created', 'id')
EVENT_RENDERERS = [Open511JSONRenderer, Open511XMLRenderer, Open511KMLRenderer]


class Events(Open511View):
    renderer_classes = EVENT_RENDERERS
    max_age = EVENT_MAX_AGE

    def page_url(self, offset, limit):
        params = [(key, value) for key, value in self.request.query_params.items() if key not in ('offset', 'limit')]
        params += [('offset', offset), ('limit', limit)]
        return f'{path("events")}?{urlencode(params)}'

    def get(self, request):
        params = request.query_params
        offset, limit = parse_pagination(params)
        # Active events first, then in the order they were recorded, the same for
        # every page so following next_url lists each event once
        filtered = filter_events(published_events(), params)
        events, has_next = page(filtered.order_by(*EVENT_ORDER), filtered, offset, limit)

        pagination = {}
        if offset > 0:
            pagination['previous_url'] = self.page_url(max(offset - limit, 0), limit)
        pagination['offset'] = str(offset)
        if has_next:
            pagination['next_url'] = self.page_url(offset + limit, limit)

        serializer = Open511EventSerializer(events, many=True, context=self.serializer_context())
        return Response({
            'events': serializer.data,
            'pagination': pagination,
            'meta': documents.meta(path('events')),
        })


class EventDetail(Open511View):
    renderer_classes = EVENT_RENDERERS
    max_age = EVENT_MAX_AGE

    def get(self, request, jurisdiction, id):
        event = None
        # Postgres can't compare text holding a NUL byte; no event id has one
        if jurisdiction == JURISDICTION_ID and '\x00' not in id:
            event = published_events().filter(id=id).first()

        if event is None:
            raise Open511Error(f"Event not found: '{jurisdiction}/{id}'", ERROR_NOT_FOUND, 404)

        serializer = Open511EventSerializer(event, context=self.serializer_context())
        return Response({
            'events': [serializer.data],
            'pagination': {'offset': '0'},
            'meta': documents.meta(event_path(event), path('events')),
        })
