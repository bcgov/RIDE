'''
Values for the Open511 API, matching what api.open511.gov.bc.ca served before
it was decommissioned so consumers can switch hosts without other changes.
'''

JURISDICTION_ID = 'drivebc.ca'
VERSION = 'v1'
LANGUAGE = 'en'

# Path the API is mounted on (see config/urls.py). Relative links in responses
# carry it so they resolve against RIDE's host.
BASE_PATH = '/api/open511'

# The http URLs below are identifiers and links the original API served, not
# requests RIDE makes; they must stay as they are for consumers that compare them
GML_NAMESPACE = 'http://www.opengis.net/gml'
EXTENSIONS_NAMESPACE = 'https://drivebc.ca/api/open511-extensions'
# The original put road delays in an http namespace, unlike every other extension
ROAD_EXTENSIONS_NAMESPACE = 'http://drivebc.ca/api/open511-extensions'  # NOSONAR(S5332) XML namespace name
GML_SRS_NAME = 'urn:ogc:def:crs:EPSG::4326'

# Service type identifiers defined by the Open511 standard
EVENTS_SERVICE_TYPE = 'http://open511.org/services/events'  # NOSONAR(S5332) identifier, not fetched
AREAS_SERVICE_TYPE = 'http://open511.org/services/areas'  # NOSONAR(S5332) identifier, not fetched

DEFAULT_LIMIT = 50
MAX_LIMIT = 500
MAX_TOLERANCE = 10000  # metres

# Error codes used by the original API
ERROR_INVALID_FORMAT = 1001
ERROR_TYPE_MISMATCH = 1003
ERROR_INVALID_COORDINATES = 1004
ERROR_INVALID_VALUE = 1005
ERROR_NOT_FOUND = 1008

# Format values the original API named in its errors, in its order
EVENT_FORMATS = ('xml', 'json', 'csv', 'kml')
RESOURCE_FORMATS = ('xml', 'json')

STATUS_ACTIVE = 'ACTIVE'
STATUS_ARCHIVED = 'ARCHIVED'
STATUS_ALL = 'ALL'
STATUSES = (STATUS_ACTIVE, STATUS_ARCHIVED, STATUS_ALL)

SEVERITIES = ('MINOR', 'MODERATE', 'MAJOR', 'UNKNOWN')

EVENT_TYPES = ('CONSTRUCTION', 'SPECIAL_EVENT', 'INCIDENT', 'WEATHER_CONDITION', 'ROAD_CONDITION')

EVENT_SUBTYPES = (
    'ACCIDENT', 'SPILL', 'OBSTRUCTION', 'HAZARD', 'ROAD_MAINTENANCE', 'ROAD_CONSTRUCTION',
    'EMERGENCY_MAINTENANCE', 'PLANNED_EVENT', 'CROWD', 'HAIL', 'THUNDERSTORM', 'HEAVY_DOWNPOUR',
    'STRONG_WINDS', 'BLOWING_DUST', 'SANDSTORM', 'INSECT_SWARMS', 'AVALANCHE_HAZARD',
    'SURFACE_WATER_HAZARD', 'MUD', 'LOOSE_GRAVEL', 'OIL_ON_ROADWAY', 'FIRE', 'SIGNAL_LIGHT_FAILURE',
    'PARTLY_ICY', 'ICE_COVERED', 'PARTLY_SNOW_PACKED', 'SNOW_PACKED', 'PARTLY_SNOW_COVERED',
    'SNOW_COVERED', 'DRIFTING_SNOW', 'POOR_VISIBILITY', 'ALMOST_IMPASSABLE', 'PASSABLE_WITH_CARE',
)

# The 11 Open511 areas: (area number, district name, geonames id). District
# names are RIDE's top level ServiceArea names followed by " District".
AREAS = (
    (1, 'Lower Mainland District', 8630136),
    (2, 'Vancouver Island District', 8630140),
    (3, 'Rocky Mountain District', 8630135),
    (4, 'West Kootenay District', 8630139),
    (5, 'Okanagan-Shuswap District', 8630138),
    (6, 'Thompson-Nicola District', 8630137),
    (7, 'Cariboo District', 8630134),
    (8, 'Peace District', 8630130),
    (9, 'Fort George District', 8630131),
    (10, 'Bulkley Stikine District', 8630133),
    (11, 'Skeena District', 8630132),
)
AREAS_BY_NAME = {name: (number, geonames_id) for number, name, geonames_id in AREAS}
AREAS_BY_ID = {f'{JURISDICTION_ID}/{number}': name for number, name, _ in AREAS}

JURISDICTION_NAME = 'Province of British Columbia'
JURISDICTION_DESCRIPTION = 'Road information for highways managed by the Government of British Columbia.'
JURISDICTION_PHONE = '(250) 387 7767'
JURISDICTION_EMAIL = 'DriveBC@gov.bc.ca'
JURISDICTION_LICENSE_URL = 'http://www.data.gov.bc.ca/local/dbc/docs/license/OGL-vbc2.0.pdf'  # NOSONAR(S5332) as served
JURISDICTION_TIMEZONE = 'America/Vancouver'


def area_id(number):
    return f'{JURISDICTION_ID}/{number}'


def geonames_url(geonames_id):
    return f'http://www.geonames.org/{geonames_id}'  # NOSONAR(S5332) area link as the original served it


def path(suffix=''):
    return f'{BASE_PATH}/{suffix}' if suffix else f'{BASE_PATH}/'
