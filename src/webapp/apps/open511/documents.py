'''
The static Open511 resources: discovery, jurisdiction, jurisdiction geography
and areas.
'''
import functools
import json
from pathlib import Path

from .constants import (
    AREAS,
    AREAS_SERVICE_TYPE,
    EVENTS_SERVICE_TYPE,
    JURISDICTION_DESCRIPTION,
    JURISDICTION_EMAIL,
    JURISDICTION_ID,
    JURISDICTION_LICENSE_URL,
    JURISDICTION_NAME,
    JURISDICTION_PHONE,
    JURISDICTION_TIMEZONE,
    LANGUAGE,
    VERSION,
    area_id,
    geonames_url,
    path,
)

GEOGRAPHY_FILE = Path(__file__).parent / 'data' / 'jurisdiction_geography.json'


def meta(url, up_url=''):
    return {'url': url, 'up_url': up_url, 'version': VERSION}


def resource_meta(url):
    ''' The meta of /areas and /jurisdiction, in the original's key order '''
    return {'url': url, 'version': VERSION, 'up_url': ''}


def discovery():
    return {
        'jurisdictions': [{
            'id': JURISDICTION_ID,
            'name': JURISDICTION_NAME,
            'url': path('jurisdiction'),
        }],
        'services': [
            {'service_type_url': EVENTS_SERVICE_TYPE, 'url': path('events')},
            {'service_type_url': AREAS_SERVICE_TYPE, 'url': path('areas')},
        ],
        'meta': {'version': VERSION, 'url': path()},
    }


def jurisdiction():
    return {
        'jurisdictions': [{
            'id': JURISDICTION_ID,
            'name': JURISDICTION_NAME,
            'url': path('jurisdiction'),
            'description': JURISDICTION_DESCRIPTION,
            'description_url': path('help'),
            'geography_url': path('jurisdictiongeography'),
            'languages': [LANGUAGE],
            'phone': JURISDICTION_PHONE,
            'license_url': JURISDICTION_LICENSE_URL,
            'timezone': JURISDICTION_TIMEZONE,
            'email': JURISDICTION_EMAIL,
            '+emergency_message': None,
            '+ivr_message': None,
        }],
        'meta': resource_meta(path('jurisdiction')),
    }


def areas():
    return {
        'areas': [
            {'url': geonames_url(geonames_id), 'name': name, 'id': area_id(number)}
            for number, name, geonames_id in AREAS
        ],
        'pagination': {'offset': 0},
        'meta': resource_meta(path('areas')),
    }


@functools.cache
def geographies():
    ''' The province boundary, loaded once '''
    with open(GEOGRAPHY_FILE) as f:
        return [json.load(f)]


def jurisdiction_geography():
    return {
        'geographies': geographies(),
        'meta': {'version': VERSION, 'url': path('jurisdictiongeography'), 'up_url': ''},
    }
