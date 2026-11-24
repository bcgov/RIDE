from datetime import datetime
from pprint import pprint
import traceback
from zoneinfo import ZoneInfo

from django.contrib.gis.geos import GeometryCollection, GEOSGeometry, Point
from django.core.management.base import BaseCommand

import psycopg
from psycopg.rows import dict_row

from apps.events.models import ExportedEvent
from apps.shared import tz_finder


url = 'postgres://{}:{}@localhost/open511_prd'

def get_start_location(row):
    if row['geometry'].geom_type == 'Point':
        start = list(row['geometry'].coords)
    else:
        start = list(row['geometry'].coords[0])

    return {'name': row['road'],
            'coords': start,
            'timezone': tz_finder.timezone_at(lng=start[0], lat=start[1]), }

def get_end_location(row):
    if row['geometry'].geom_type == 'Point':
        return None

    end = list(row['geometry'].coords[-1])

    return { 'name': row['road'], 'coords': end, }

def get_geometry(row):
    geometry = row['geometry']
    collection = GeometryCollection()

    if geometry.geom_type == 'Point':
        collection.append(row['geometry'])
    elif geometry.geom_type == 'LineString':
        collection.append(Point(geometry[0]))
        collection.append(Point(geometry[-1]))
        collection.append(geometry)

    return collection

DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']
SCHEDULE = {
    'allDay': False,
    'mon': False, 'tue': False, 'wed': False, 'thu': False, 'fri': False, 'sat': False, 'sun': False,
    'startTime': None,
    'endTime': None,
    'type': 'week'
}

def get_time(minutes):
    ''' Convert a time in minutes from midnight to 'hh:mm', 24 hour clock '''
    return f'{int(minutes / 60):02}:{minutes % 60:02}'

def get_schedules(row):
    '''
    Convert Open511 schedule to RIDE schedule

    By the query used to retrieve op5_event_hist rows, the schedule for an event
    is of the form:

        [
            [
                <numbered day of the week, starting at 1, on Monday>,
                <start time in minutes from midnight>,
                <end time in minutes from midnight>
            ],
            ...
        ]

    for example:

        [[1,480,1020], [2,480,1020], [3,480,1020], [4,480,1020]]

    is Monday to Thursday, 8am to 5pm.  In the given data, all start and end
    clock times are identical; no day of the week has a different start/end.
    '''

    schedules = []

    if row['schedule'] is not None:
        schedule = SCHEDULE.copy()
        schedules.append(schedule)
        schedule['startTime'] = get_time(row['schedule'][0][1])
        schedule['endTime'] = get_time(row['schedule'][0][2])
        for day in row['schedule']:
            schedule[DAYS[day[0] - 1]] = True

    return schedules


def get_type(row):
    if row['type'] in ['INCIDENT', 'SPECIAL EVENT']:
        return 'Incident'
    elif row['type'] in ['CONSTRUCTION']:
        return 'Planned event'

    return 'ROAD_CONDITION'

timezone = ZoneInfo('America/Vancouver')

# Open511 to RIDE
FIELD_MAPPING = {
    'source_id': 'id',
    'type': 'event_type',
    'direction': 'direction',
    'severity': 'severity',
    'service_area_number': 'service_area',
    'description': 'description',
    'ivr_message': 'ivr',
}

def save_event(row):

    event = {}
    meta = {}

    for source, target in FIELD_MAPPING.items():
        event[target] = row[source]
    event['ivr'] = '' if event['ivr'] is None else event['ivr']

    event['user'] = row['last_update_userid']
    event['event_type'] = get_type(row)
    event['status'] = 'Active' if row['status'] == 'ACTIVE' else 'Inactive'
    event['approved'] = True

    event['start'] = get_start_location(row)
    event['end'] = get_end_location(row)
    event['geometry'] = get_geometry(row)

    event['created'] = row['created_time'].replace(tzinfo=timezone)
    event['last_updated'] = row['updated_time'].replace(tzinfo=timezone)
    event['schedules'] = get_schedules(row)
    if row['end_datetime'] is not None:
        event['end_time'] = row['end_datetime'].replace(tzinfo=timezone)
    if row['type'] == 'CONSTRUCTION':
        event['start_time'] = row['start_datetime'].replace(tzinfo=timezone)

    if row['state']:
        event['impacts'] = [row['state']]

    event['situation'] = row['cause']

    meta['last_update_userid'] = row['last_update_userid']
    meta['last_publish_userid'] = row['last_publish_userid']

    event['meta'] = meta

    save = False

    # last updated check if approval
    if row['last_update_userid'] != row['last_publish_userid']:
        event['approved'] = False
        event['last_updated'] = row['effective_date'].replace(tzinfo=timezone)
        save = True

    e = ExportedEvent(**event)
    e.save()

    # for events approved by someone else, add an approval record to match what
    # RIDE does
    if save:
        e.meta = {}
        e.user = row['last_publish_userid']
        e.approved = True
        e.save()


num_events = 0
total_events = 0
events_width = 0
num_rows = 0
total_rows = 0
rows_width = 0
num_errors = 0
all_rows = 0
current_event = None


def print_status():
    rows = f'{num_rows:{rows_width}d}/{total_rows}'
    events = f'{num_events:{events_width}d}/{total_events}'
    print(f' {rows:<12} {events:<12} {num_errors:<12} {current_event}', end='\r')


class Command(BaseCommand):

    help = 'Import data from Open511 final PROD dump Nov. 2026'
    suppressed_base_arguments = ['--verbosity', '--no-color', '--force-color',
                                 '--traceback', '--pythonpath', '--settings',
                                 '--version', ]

    def add_arguments(self, parser):
        parser.add_argument('template', help='source_id template for LIKE clause (e.g., DBC-____)', )
        parser.add_argument('username', help='username for both ride and open511_prd databases', )
        parser.add_argument('password', help='password for user', )
        parser.add_argument('-r', '--reset', action='store_true',
                            help='Wipe previous run data (events and hist_status)')

    def handle(self, *args, **options):
        print('Importing Open511 data')
        global num_rows, num_events, total_rows, total_events, current_event, rows_width, events_width, num_errors, all_rows
        errors = set()

        log = open('errors.txt', 'w')

        try:
            connection = psycopg.Connection.connect(
                url.format(options['username'], options['password']),
                autocommit=True,
                row_factory=dict_row
            )
            cursor = connection.cursor()

            print(f'{'rows':<12} {'events':<12} {'errors':<12} current event')

            if options['reset']:
                reset(None, connection)

            while all_rows < 10000:
                events = [row['source_id'] for row in connection.execute(ids_query, (options['template'], )).fetchall()]

                total_events = len(events)
                total_rows = cursor.execute(op5_count_query, (events, )).fetchone()['count']
                rows_width = len(str(total_rows))
                events_width = len(str(total_events))

                start = datetime.now()
                cursor.execute(op5_query, (events, ))

                for row in cursor:

                    if current_event != row['source_id']:
                        current_event = row['source_id']
                        num_events += 1
                    row['direction'] = directions.get(row['direction'])
                    row['type'] = types.get(row['type'])
                    row['cause'] = causes.get(row['cause'])
                    row['status'] = statuses.get(row['status'])
                    row['state'] = states.get(row['state'])
                    row['district'] = districts.get(row['district'])
                    row['severity'] = severity.get(row['severity'])
                    row['road'] = roads.get(row['road'])
                    row['geometry'] = GEOSGeometry(row['geometry'])

                    try:
                        save_event(row)
                        connection.execute(update_query, { 'id': row['event_hist_id'], 'status': 'imported', 'notes': '' })
                    except Exception as e:
                        notes = traceback.format_exc()
                        connection.execute(update_query, { 'id': row['event_hist_id'], 'status': 'error', 'notes': notes })
                        num_errors += 1

                    num_rows += 1
                    all_rows += 1
                    print_status()

                num_rows = 0
                num_events = 0
                print()

            finish = datetime.now()
            delta = finish - start
            print(f'completed in {delta}, {delta / total_rows} per row')

            print_status()
            print()

        except Exception as e:
            print()
            traceback.print_exception(e, limit=4)

        finally:
            if cursor:
                cursor.close()
            if connection:
                connection.close()
            if log:
                log.close()


def reset(connection):
    ExportedEvent.objects.all().delete()
    connection.execute('DELETE FROM event_hist_status')


# get the number of rows in the op5_event_hist table for the given set of source_ids
op5_count_query = '''
SELECT COUNT(*)
FROM
              op5_event_hist AS e
    LEFT JOIN event_hist_status AS hs ON hs.event_hist_id = e.event_hist_id
WHERE
        e.status != 'ignore'
    AND hs.status IS NULL
    AND source_id = ANY(%s)
'''

# get the source_ids for the given template, 1000 at a time, for source_id
# records not found in the event_hist_status table (i.e., not imported or error)
ids_query = '''
SELECT DISTINCT(source_id)
FROM (
	SELECT source_id
	FROM
                  public.op5_event_hist AS e
        LEFT JOIN event_hist_status AS hs ON hs.event_hist_id = e.event_hist_id
	WHERE
            source_id LIKE %s
        AND e.status != 'ignore'
        AND hs.status IS NULL
	ORDER BY source_id
	LIMIT 1000
)
'''

# get the importable data from event_hist_id, limited to the set of source_ids
op5_query = '''
SELECT
      e.event_hist_id
    , e.effective_date
    , e.end_date
    , e.event_id
    , e.source_id
    , e.headline
    , e.ivr_message
    , e.description
    , e.created_time
    , e.updated_time
    , e.event_type_id AS type
    , e.severity_type_id AS severity
    , e.status_type_id AS status
    , e.last_update_userid
    , e.last_publish_userid
    , e.linear_reference_km
    , e.service_area_number
    , e.midpoint_latitude
    , e.midpoint_longitude
    , st_astext(e.geometry) AS geometry
    , r.from_description
    , r.to_description
    , r.delay_description
    , r.detour_description
    , r.road_direction_scope_type_id AS direction
    , r.road_state_type_id AS state
    , r.road_id AS road
    , c.cause_type_id AS cause
    , a.area_id AS district
    , s.schedule
    , ss.start_datetime
    , ss.end_datetime
FROM
            op5_event_hist AS e
    LEFT JOIN event_hist_status AS hs ON hs.event_hist_id = e.event_hist_id
    LEFT JOIN op5_event_road AS r ON e.event_id = r.event_id
    LEFT JOIN op5_event_cause AS c ON e.event_id = c.event_id
    LEFT JOIN op5_event_area AS a ON e.event_id = a.event_id
    LEFT JOIN op5_schedule AS ss ON e.event_id = ss.event_id
    LEFT JOIN (
        SELECT
              event_id
            , ARRAY_AGG(
                  ARRAY[week_day_type_id, start_time, end_time]
                  ORDER BY week_day_type_id
              ) AS schedule
        FROM
                      public.op5_schedule AS s
            LEFT JOIN public.op5_schedule_day AS d ON d.schedule_id = s.schedule_id
        GROUP BY event_id
        HAVING count(week_day_type_id) > 0
        ORDER BY event_id DESC
    ) AS s ON e.event_id = s.event_id
WHERE
        e.status != 'ignore'
    AND hs.status IS NULL
    AND source_id = ANY(%s)
ORDER BY
    source_id, event_hist_id
'''

# upsert query to record status in event_hist_status
update_query = '''
INSERT INTO event_hist_status (event_hist_id, status, notes)
VALUES (%(id)s, %(status)s, %(notes)s)
ON CONFLICT (event_hist_id)
DO UPDATE
SET
    status = %(status)s,
    notes = %(notes)s
'''

# imported lookup tables from database

statuses = {
    1: 'ACTIVE',
    2: 'ARCHIVED'
}

schedules = {
    1: 'continuous',
    2: 'recurring',
}

severity = {
    1: 'MINOR',
    2: 'MODERATE',
    3: 'MAJOR',
    4: 'UNKNOWN'
}

causes = {
    1: 'ACCIDENT',
    2: 'SPILL',
    3: 'OBSTRUCTION',
    4: 'HAZARD',
    5: 'ROAD_MAINTENANCE',
    6: 'ROAD_CONSTRUCTION',
    7: 'EMERGENCY_MAINTENANCE',
    8: 'PLANNED_EVENT',
    9: 'CROWD',
    10: 'HAIL',
    11: 'THUNDERSTORM',
    12: 'HEAVY_DOWNPOUR',
    13: 'STRONG_WINDS',
    14: 'BLOWING_DUST',
    15: 'SANDSTORM',
    16: 'INSECT_SWARMS',
    17: 'AVALANCHE_HAZARD',
    18: 'SURFACE_WATER_HAZARD',
    19: 'MUD',
    20: 'LOOSE_GRAVEL',
    21: 'OIL_ON_ROADWAY',
    22: 'FIRE',
    23: 'SIGNAL_LIGHT_FAILURE',
    24: 'PARTLY_ICY',
    25: 'ICE_COVERED',
    26: 'PARTLY_SNOW_PACKED',
    27: 'SNOW_PACKED',
    28: 'PARTLY_SNOW_COVERED',
    29: 'SNOW_COVERED',
    30: 'DRIFTING_SNOW',
    31: 'POOR_VISIBILITY',
    32: 'ALMOST_IMPASSABLE',
    33: 'PASSABLE_WITH_CARE'
}

types = {
    1: 'CONSTRUCTION',
    2: 'SPECIAL_EVENT',
    3: 'INCIDENT',
    4: 'WEATHER_CONDITION',
    5: 'ROAD_CONDITION'
}

roads = {
    1: 'Highway 1',
    2: 'Highway 1A',
    3: 'Highway 2',
    4: 'Highway 3',
    5: 'Highway 3A',
    6: 'Highway 3B',
    7: 'Highway 4',
    8: 'Highway 4A',
    9: 'Highway 5',
    10: 'Highway 5A',
    11: 'Highway 6',
    12: 'Highway 7',
    13: 'Highway 7B',
    14: 'Highway 8',
    15: 'Highway 9',
    16: 'Highway 10',
    17: 'Highway 11',
    18: 'Highway 12',
    19: 'Highway 13',
    20: 'Highway 14',
    21: 'Highway 15',
    22: 'Highway 16',
    23: 'Highway 17',
    24: 'Highway 17A',
    25: 'Highway 18',
    26: 'Highway 19',
    27: 'Highway 19A',
    28: 'Highway 20',
    29: 'Highway 21',
    30: 'Highway 22',
    31: 'Highway 22A',
    32: 'Highway 23',
    33: 'Highway 24',
    34: 'Highway 26',
    35: 'Highway 27',
    36: 'Highway 28',
    37: 'Highway 29',
    38: 'Highway 30',
    39: 'Highway 31',
    40: 'Highway 31A',
    41: 'Highway 33',
    42: 'Highway 35',
    43: 'Highway 37',
    44: 'Highway 37A',
    45: 'Highway 39',
    46: 'Highway 41',
    47: 'Highway 43',
    48: 'Highway 49',
    49: 'Highway 51',
    50: 'Highway 52 N',
    51: 'Highway 59',
    52: 'Highway 77',
    53: 'Highway 91',
    54: 'Highway 91A',
    55: 'Highway 93',
    56: 'Highway 95',
    57: 'Highway 95A',
    58: 'Highway 97',
    59: 'Highway 97A',
    60: 'Highway 97B',
    61: 'Highway 97C',
    62: 'Highway 97D',
    63: 'Highway 99',
    64: 'Highway 101',
    65: 'Highway 103',
    66: 'Highway 113',
    67: 'Highway 118',
    68: 'Highway 395',
    69: 'Atlin Hwy',
    70: 'Coalmont Rd',
    71: 'Head Bay Rd',
    72: 'Hemlock Valley Rd',
    73: 'Horsefly Rd',
    74: 'Likely Rd',
    75: 'Morris Valley Rd',
    76: 'Mount Washington Rd',
    77: 'Port Mellon Hwy',
    79: 'Westside Rd',
    80: 'Adams Lake Ferry',
    81: 'Arrow Park Ferry',
    82: 'Barnston Island Ferry',
    83: 'Big Bar Reaction Ferry',
    84: 'Francois Lake Ferry',
    85: 'Glade Ferry',
    86: 'Harrop Ferry',
    87: 'Highway 6 EW',
    88: 'Highway 6 NS',
    89: 'Highway 40',
    90: 'Highway 52 E',
    91: 'Kootenay Lake Ferry',
    92: 'Little Fort Ferry',
    93: 'Lytton Ferry',
    94: 'McLure Ferry',
    95: 'Needles Ferry',
    96: "Nisga'a Hwy",
    97: 'Ocean View Dr',
    98: 'Upper Arrow Lake Ferry',
    99: 'Usk Ferry',
    101: 'Highway 17 SFPR',
    111: 'Highway 1 EB (SA13)',
    121: 'Jaffray-Baynes Lake Rd',
    122: 'Maple Dr',
    123: 'Telegraph Creek Rd',
    124: 'Westcoast Rd',
    125: 'Highway 99A',
    126: 'Wardner-Fort Steele Rd',
    127: 'Mission Rd',
    128: 'Nazko Rd',
    129: 'Fording Mine Road',
    130: 'Corbin Rd',
    131: 'Other Roads',
    132: 'Kikomun Rd',
    133: 'Dog Creek Rd',
    134: 'Cecil Lake Rd',
    135: 'Blackwater Rd',
    136: 'Wycliffe Rd',
    137: 'Boulder St',
    138: 'Dicken Rd',
    139: 'King St',
    140: 'Toby Creek Rd',
    141: 'Road 40',
    142: 'Kicking Horse Trail',
    143: 'Wycliffe Park Rd',
    144: 'Mountain House Rd',
    145: 'Athalmer Rd',
    146: 'Horse Lake Rd',
    147: 'Highway 7A',
    148: 'Fording Mine Rd',
    149: 'Highway 62',
    150: 'Horsefly-Likely Rd',
    151: 'Airport Way',
    152: 'Atlin Highway',
    153: 'Big Bar Ferry',
    154: 'Coalmont Road',
    155: 'Head Bay Road',
    156: 'Hemlock Valley Road',
    157: 'Highway 6EW',
    158: 'Highway 6NS',
    159: 'Highway 52',
    160: 'Highway 52E',
    161: 'Horsefly Road',
    162: 'Likely Road',
    163: 'Morris Valley Road',
    164: 'Mount Washington Road',
    165: "Nisga'a Highway",
    166: 'Port Mellon Highway',
    167: 'Queen Charlotte City - Skidegate Road',
    168: 'Westside Road'
}

states = {
    1: { id: 7, 'label': 'Closed', 'closed': True},
    2: { id: 28, 'label': 'Lane closures in both directions', 'closed': False },
    3: { id: 55, 'label': 'Single lane alternating traffic', 'closed': False },
    4: { id: 38, 'label': 'Open to traffic', 'closed': False },
}

directions = {
    1: 'N',
    2: 'NW',
    3: 'W',
    4: 'SW',
    5: 'S',
    6: 'SE',
    7: 'E',
    8: 'NE',
    9: 'NONE',
    10: 'BOTH'
}

districts = {
    1: "Lower Mainland District",
    2: "Vancouver Island District",
    3: "Rocky Mountain District",
    4: "West Kootenay District",
    5: "Okanagan-Shuswap District",
    6: "Thompson-Nicola District",
    7: "Cariboo District",
    8: "Peace District",
    9: "Fort George District",
    10: "Bulkley Stikine District",
    11: "Skeena District"
}