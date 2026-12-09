from urllib.parse import urlencode

from rest_framework.permissions import AllowAny
from rest_framework.renderers import JSONRenderer
from rest_framework.response import Response
from rest_framework.views import APIView

from apps.events.models import Event, TrafficImpact

from . import documents
from .constants import ERROR_NOT_FOUND, JURISDICTION_ID, path
from .errors import Open511Error
from .filters import EXCLUDED_EVENT_TYPES, filter_events, filter_road_name, parse_pagination
from .renderers import Open511XMLRenderer
from .serializers import Open511EventSerializer, event_path


def published_events():
    ''' The latest approved version of every event published to Open511 '''
    return Event.current.exclude(
        event_type__in=EXCLUDED_EVENT_TYPES,
    ).select_related(
        'segment__route',
        'service_area__parent',
    ).defer(
        'meta',
        'polygon',
        'description',
        'segment__geometry',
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
    renderer_classes = [JSONRenderer, Open511XMLRenderer]
    http_method_names = ['get', 'head', 'options']

    def handle_exception(self, exc):
        if isinstance(exc, Open511Error):
            return Response(exc.as_data(), status=exc.http_status)

        return super().handle_exception(exc)

    def finalize_response(self, request, response, *args, **kwargs):
        response = super().finalize_response(request, response, *args, **kwargs)
        response['Access-Control-Allow-Origin'] = '*'
        response['Access-Control-Allow-Methods'] = 'GET, OPTIONS'
        return response

    def serializer_context(self):
        return {
            'request': self.request,
            'closed_impact_ids': set(TrafficImpact.objects.filter(closed=True).values_list('id', flat=True)),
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


class Events(Open511View):
    def page_url(self, offset, limit):
        params = [(key, value) for key, value in self.request.query_params.items() if key not in ('offset', 'limit')]
        params += [('offset', offset), ('limit', limit)]
        return f'{path("events")}?{urlencode(params)}'

    def get(self, request):
        params = request.query_params
        offset, limit = parse_pagination(params)
        queryset = filter_events(published_events(), params).order_by('created', 'id')

        road_name = params.get('road_name')
        if road_name:
            events = filter_road_name(queryset, road_name)[offset:offset + limit + 1]
        else:
            # One extra row tells whether there is a next page
            events = list(queryset[offset:offset + limit + 1])

        has_next = len(events) > limit
        events = events[:limit]

        pagination = {'offset': str(offset)}
        if offset > 0:
            pagination['previous_url'] = self.page_url(max(offset - limit, 0), limit)
        if has_next:
            pagination['next_url'] = self.page_url(offset + limit, limit)

        serializer = Open511EventSerializer(events, many=True, context=self.serializer_context())
        return Response({
            'events': serializer.data,
            'pagination': pagination,
            'meta': documents.meta(path('events')),
        })


class EventDetail(Open511View):
    def get(self, request, jurisdiction, id):
        event = None
        if jurisdiction == JURISDICTION_ID:
            event = published_events().filter(id=id).first()

        if event is None:
            raise Open511Error(f"Event not found: '{jurisdiction}/{id}'", ERROR_NOT_FOUND, 404)

        serializer = Open511EventSerializer(event, context=self.serializer_context())
        return Response({
            'events': [serializer.data],
            'pagination': {'offset': '0'},
            'meta': documents.meta(event_path(event), path('events')),
        })
