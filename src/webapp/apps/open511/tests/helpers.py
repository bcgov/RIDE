import json
from datetime import datetime, timezone
from itertools import count
from pathlib import Path

from django.contrib.auth import get_user_model
from django.contrib.gis.geos import GeometryCollection, LineString, Point

from apps.events.models import Event, TrafficImpact
from apps.organizations.models import ServiceArea

TEST_DATA = Path(__file__).parents[1] / 'test_data'

# Shape of one event as api.open511.gov.bc.ca served it (captured 2026-12-09)
LIVE_EVENT_JSON = json.loads((TEST_DATA / 'live_event.json').read_text())
LIVE_EVENT_XML = (TEST_DATA / 'live_event.xml').read_text()

PLANNED_EVENT = 'Planned event'
INCIDENT = 'Incident'

# A point near Williams Lake, in the Cariboo district
WILLIAMS_LAKE = (-122.14, 52.13)

_ids = count(100000)


def get_user():
    user, _ = get_user_model().objects.get_or_create(username='open511-tests')
    return user


def closed_impact():
    return TrafficImpact.objects.filter(closed=True).order_by('id').first()


def open_impact():
    return TrafficImpact.objects.filter(closed=False).order_by('id').first()


def district_area(district):
    ''' A service area within a district, from the service areas fixture '''
    return ServiceArea.objects.filter(parent__name=district).order_by('id').first()


def point_geometry(lon, lat):
    return GeometryCollection(Point(lon, lat, srid=4326), srid=4326)


def line_geometry(start, end):
    return GeometryCollection(
        Point(*start, srid=4326),
        Point(*end, srid=4326),
        LineString(start, end, srid=4326),
        srid=4326,
    )


def make_event(**fields):
    '''
    Create an approved, current event. Every field can be overridden; pass
    id to add a version to an existing event.
    '''
    lon, lat = fields.pop('coords', WILLIAMS_LAKE)
    defaults = {
        'id': f'RIDE-{next(_ids)}',
        'user': get_user(),
        'event_type': INCIDENT,
        'status': 'Active',
        'severity': 'Minor',
        'direction': 'Both directions',
        'situation': 0,
        'approved': True,
        'start': {'name': 'Highway 97', 'coords': [lon, lat], 'ROAD_NAME_FULL': 'Cariboo Highway'},
        'geometry': point_geometry(lon, lat),
        'service_area': district_area('Cariboo'),
        'created': datetime(2026, 7, 14, 21, 44, 12, tzinfo=timezone.utc),
    }
    defaults.update(fields)
    return Event.objects.create(**defaults)


def events_by_id(response):
    return {event['id']: event for event in response.json()['events']}


def ids(response):
    return {event['id'].split('/', 1)[1] for event in response.json()['events']}

