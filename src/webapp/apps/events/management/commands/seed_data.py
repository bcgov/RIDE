import copy
import json
import math
import random
import uuid
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

from allauth.socialaccount.models import SocialAccount
from django.conf import settings
from django.contrib.auth import get_user_model
from django.contrib.auth.models import Permission
from django.contrib.contenttypes.models import ContentType
from django.contrib.gis.geos import GeometryCollection, LineString, Point
from django.core.management.base import BaseCommand, CommandError
from django.db import transaction
from django.db.models import IntegerField, Max, ProtectedError
from django.db.models.functions import Cast
from django.test import override_settings
from rest_framework.test import APIRequestFactory

from apps.events.helpers import get_chainup_next_update, get_default_next_update
from apps.events.models import (
    Condition,
    Event,
    Note,
    RouteGeometry,
    TrafficImpact,
)
from apps.events.serializers import ChainUpEventSerializer, EventSerializer, RcSerializer
from apps.organizations.models import Organization, ServiceArea
from apps.segments.models import AvalancheArea, ChainUp, Route, Segment
from apps.segments.serializers import (
    AVALANCHE_AREA_BUFFER_METRES,
    MIN_LENGTH_METRES,
    AvalancheAreaSerializer,
    get_active_avalanche_events,
    has_active_events,
    turns_back,
)
from apps.shared import tz_finder
from apps.users.models import Request
from config.adapter import get_oidc_claims

# (category, situation ids) by event type; from PHRASES in
# frontend/app/events/references.js, without ferry situations
SITUATIONS = {
    'Incident': {
        'Avalanche': [84, 279, 283, 86],
        'Hazard': [90, 91, 92, 104, 76, 77, 78, 87, 188, 79, 80, 285, 296,
                   106, 305, 108, 103, 105, 81, 93, 95, 192, 218, 88, 107,
                   96, 72, 89, 144, 97, 98, 99, 295, 100, 298, 102, 300],
        'Special event': [287],
    },
    'Planned event': {
        'Avalanche': [13, 292],
        'Construction': [10, 11, 282, 12, 226],
        'Maintenance': [15, 19, 284, 205, 245, 21, 280, 25, 191, 28, 68, 69,
                        70, 94, 71, 112, 109, 110, 111, 251, 113, 117, 114,
                        115, 116],
        'Special event': [7],
    },
}

DIRECTIONS = ['Both directions', 'Northbound', 'Eastbound', 'Southbound', 'Westbound']
DIRECTION_NAMES = ['North', 'Northeast', 'East', 'Southeast', 'South', 'Southwest', 'West', 'Northwest']

# Additional information for pending updates, so the update always changes something
UPDATE_NOTES = [
    'Crews on scene. Expect delays.',
    'Detour in place on local roads.',
    'Work extended because of weather.',
    'Single lane alternating traffic with flaggers.',
    'Use an alternate route if possible.',
]

# Sample organizations and their users.  --clear deletes users whose
# username starts with the prefix; they have no password, so can't sign in.
SAMPLE_USER_PREFIX = 'sample_'
SUBMITTERS_PER_ORGANIZATION = 2
ORGANIZATION_SUFFIXES = ['Road Services', 'Roads', 'Highways', 'Contracting', 'Maintenance', 'Roadworks']
ORGANIZATION_NAME_LENGTH = 30  # the organization form's limit
FIRST_NAMES = ['Alex', 'Amrit', 'Avery', 'Casey', 'Ethan', 'Harper', 'Jamie', 'Jordan', 'Liam', 'Maya',
               'Morgan', 'Noah', 'Priya', 'Quinn', 'Riley', 'Rowan', 'Sam', 'Sofia', 'Taylor', 'Wei']
LAST_NAMES = ['Anderson', 'Brown', 'Campbell', 'Chen', 'Dhillon', 'Fraser', 'Gill', 'Kaur', 'Lee', 'MacDonald',
              'Martin', 'Nguyen', 'Park', 'Roy', 'Sandhu', 'Singh', 'Thompson', 'Tremblay', 'Wilson', 'Wong']

# MOTI's RIDE operators, whose organization has every service area
OPERATORS_ORGANIZATION = 'TMCBC Operators'

# Share of published events created by a superuser in no organization, so
# "created by my organization" leaves some events out
OUTSIDE_SHARE = 0.15

# Minimum pending events, road conditions and chain-ups in --user's areas
USER_PENDING = 3
USER_BULK = 3  # road conditions and chain-ups, by --user, another member and the outsider

LOCATION_ATTEMPTS = 20

# Sample avalanche areas: names like "Cedar Creek slide path", and a stretch
# of road this long in metres
AVALANCHE_AREA_PLACES = ['Boulder Gully', 'Cedar Creek', 'Goat Ridge', 'Hemlock Gully', 'Juniper Creek',
                         'Lynx Bluff', 'Marmot Bluff', 'Ptarmigan Gully', 'Raven Ridge', 'Snowshoe Creek',
                         'Talus Bluff', 'Whisky Jack Creek']
AVALANCHE_AREA_KINDS = ['slide path', 'avalanche path', 'chutes']
AVALANCHE_AREA_LENGTH = (500, 3000)
AVALANCHE_POINT_NAMES = ['Upper gate', 'Lower gate', 'Pullout', 'Brake check', 'Chain-off area', 'Km 4 marker',
                         'Km 12 marker', 'Bridge', 'Rest area', 'Culvert', 'Sign post', 'Gravel pit']
AVALANCHE_POINT_NOTES = ['Gate on the shoulder', 'Room to turn a plow', 'Sign on the uphill side',
                         'Just past the bridge', 'Wide shoulder for parking']

# Share of the avalanche areas with an active event, which can't be changed in
# Map settings, and of the other events along a road that are avalanche events
# outside the areas, as added on the Events map
AVALANCHE_EVENT_SHARE = 0.7
AD_HOC_AVALANCHE_SHARE = 0.1

# Sample segments and routes have ids from here, past any Ministry ones, so
# --clear can tell them apart.  Segments are runs of winding roads this many
# metres long, in steps this long, kept this far inside their service area;
# the shared one follows another highway this far before turning off.
SAMPLE_ID_START = 900000
SEGMENT_LENGTH = (4000, 15000)
SEGMENTS_PER_RUN = (1, 4)
DEFAULT_SEGMENTS = 20
RUN_GAP = (5, 40)  # km of milepost between runs on a highway
ROAD_STEP = 150
ROAD_MARGIN = 100
SHARED_LENGTH = (2000, 5000)
HIGHWAY_NAMES = ['Highway 1', 'Highway 3', 'Highway 5', 'Highway 6', 'Highway 16', 'Highway 20',
                 'Highway 24', 'Highway 31', 'Highway 37', 'Highway 95', 'Highway 97', 'Highway 99']
ROAD_PLACES = ['Anderson Rd', 'Bear Creek FSR', 'Beaver Lake Rd', 'Cedar Ave', 'Chain Lake Rd', 'Coyote Creek Bridge',
               'Deer Park Rd', 'Eagle Pass Summit', 'Elk Creek Rd', 'Fish Hatchery Rd', 'Granite Creek Bridge',
               'Hidden Valley Rd', 'Junction Hwy 5A', 'Lakeview Dr', 'Larch Hill Rd', 'Mill Rd', 'Mission Creek FSR',
               'Moose Meadow Rest Area', 'Old Ferry Rd', 'Pine Flats Rd', 'Ranch Rd', 'Ridge Rd', 'Silver Star Rd',
               'Spruce Grove Rd', 'Station St', 'Tamarack Bridge', 'Valley View Rd', 'Willow Creek Rd']
TOWN_NAMES = ['Beaver Falls', 'Cedar Flats', 'Elk Ridge', 'Fox Lake', 'Granite Creek', 'Larch Hill', 'Moose Meadows',
              'Pine Bluff', 'Silver Lake', 'Spruce Grove', 'Willow Point']
TOWN_DIRECTIONS = ['north', 'south', 'east', 'west']


def area_label(service_area):
    ''' "01 - South Island", matching the frontend service area labels '''

    return f'{service_area.sortingOrder:02} - {service_area.name}' if service_area else ''


def iso(dt):
    return dt.isoformat().replace('+00:00', 'Z')


def road_name(segment):
    ''' Return the event location name for a segment, e.g., "Hwy 1" '''
    return segment.route.name.replace('Highway ', 'Hwy ')


def line_parts(geometry):
    ''' Return the LineStrings in a geometry, e.g., a segment clipped to an area '''

    if geometry.geom_type == 'LineString':
        return [geometry]

    if geometry.geom_type in ('MultiLineString', 'GeometryCollection'):
        return [line for part in geometry for line in line_parts(part)]

    return []


def location_point(key, segment, coords):
    '''
    A start or end location with the fields the event form saves (form
    LOCATION_BLANK), plus a reference location worded as the form's
    population centres, e.g., "12km North of Keremeos", measured from the
    nearer end named in the segment, e.g., "Highway 3A - Keremeos to Green
    Mountain Road".  Events without them break the form.
    '''

    nearby = []
    _, _, ends = segment.name.partition(' - ')
    names = ends.split(' to ', 1)
    points = [segment.primary_point, segment.secondary_point]
    if len(names) == 2 and all(points):
        here = Point(coords, srid=4326)
        name, place = min(zip(names, points), key=lambda end: end[1].distance(here))
        km = place.transform(3005, clone=True).distance(here.transform(3005, clone=True)) / 1000
        distance = f'{round(km * 1000)}m' if km < 1 else f'{round(km)}km'
        nearby.append({
            'id': f'{key}-seed-{segment.id}-{names.index(name)}',
            'source': 'bcgnws',
            'name': name,
            'coords': list(place.coords),
            'distance': round(km, 3),
            'direction': compass_direction(place.coords, coords),
            'phrase': f'{distance} {compass_direction(place.coords, coords)} of {name}',
        })

    return {
        'name': road_name(segment),
        'coords': list(coords),
        'alias': None,
        'aliases': [],
        'useAlias': True,
        'other': None,
        'useOther': False,
        'nearby': nearby,
        'nearbyPending': False,
        'nearbyError': '',
    }


def avalanche_location(key, segment, coords):
    '''
    An avalanche point's location: an event location, named as Map settings
    names a point snapped to the road ("Highway 97", not "Hwy 97")
    '''

    location = location_point(key, segment, coords)
    location['name'] = location['alias'] = segment.route.name
    location['aliases'] = [segment.route.name]
    return location


def line_stretch(line, a, b):
    ''' The part of a line between two fractions of its length: first point, the vertices between, last point '''

    first = line.interpolate_normalized(a)
    last = line.interpolate_normalized(b)
    between = [coords for coords in line.coords
               if a < line.project_normalized(Point(coords, srid=line.srid)) < b]
    return LineString([first.coords, *between, last.coords])


def stretch_location(segment, path):
    '''
    Return (start, end, geometry) for a stretch of the segment, with geometry
    ordered start point, end point, line, matching events created through the form.
    '''

    first, last = path.coords[0], path.coords[-1]
    start = location_point('start', segment, first)
    end = location_point('end', segment, last)
    geometry = GeometryCollection(Point(first), Point(last), LineString(path.coords))
    return start, end, json.loads(geometry.json)


def compass_direction(origin, target):
    ''' As the frontend's getCardinalDirection(origin, target, true) '''

    lat1, lat2 = math.radians(origin[1]), math.radians(target[1])
    d_lon = math.radians(target[0] - origin[0])
    y = math.sin(d_lon) * math.cos(lat2)
    x = math.cos(lat1) * math.sin(lat2) - math.sin(lat1) * math.cos(lat2) * math.cos(d_lon)
    bearing = (math.degrees(math.atan2(y, x)) + 360) % 360
    return DIRECTION_NAMES[round(bearing / 45) % 8]


def sample_segments():
    ''' Every version of the sample segments, by their ids '''
    return Segment.objects.annotate(number=Cast('id', IntegerField())).filter(number__gte=SAMPLE_ID_START)


def area_routes(area):
    ''' The routes of the area's segments, as update_area_routes lists them '''
    return sorted(Segment.objects.filter(id__in=[str(segment_id) for segment_id in area.segments], latest=True)
                                 .values_list('route_id', flat=True)
                                 .distinct())


def point_inside(polygon, prepared):
    ''' A random point inside the polygon, as coordinates, or None '''

    x1, y1, x2, y2 = polygon.extent
    for _ in range(LOCATION_ATTEMPTS):
        coords = (random.uniform(x1, x2), random.uniform(y1, y2))
        if prepared.contains(Point(coords, srid=polygon.srid)):
            return coords
    return None


def road_walk(prepared, start, heading, length):
    '''
    A winding road about length metres long from start inside the prepared
    polygon (EPSG:3005), turning gently and away from its edge.  Returns
    (coordinates, final heading in degrees), or None if it gets stuck.
    '''

    coords = [start]
    turn = 0
    for _ in range(round(length / ROAD_STEP)):
        for attempt in range(LOCATION_ATTEMPTS):
            # bends that ease off, or sharper turns the longer it's stuck at the edge
            turn = 0.7 * turn + random.gauss(0, 2) if not attempt else random.uniform(-15, 15) * attempt
            step = math.radians(heading + turn)
            x, y = coords[-1][0] + ROAD_STEP * math.sin(step), coords[-1][1] + ROAD_STEP * math.cos(step)
            if prepared.contains(Point(x, y, srid=3005)):
                break
        else:
            return None

        heading += turn
        turn = turn if not attempt else 0
        coords.append((x, y))

    return coords, heading


def lonlat_line(coords):
    ''' A LineString in EPSG:4326 from EPSG:3005 coordinates, rounded as the Ministry segments are '''

    line = LineString(coords, srid=3005).transform(4326, clone=True)
    return LineString([(round(x, 5), round(y, 5)) for x, y in line.coords], srid=4326)


def needs_approval(data):
    ''' As EventSerializer.is_automatically_approved for a new event '''
    return data['details']['severity'] != 'Minor' or any(impact['closed'] for impact in data['impacts'])


def start_area_id(start):
    ''' The service area EventSerializer gives an event starting here '''
    point = Point(start['coords'][0], start['coords'][1])
    area = ServiceArea.objects.filter(parent__isnull=False, geometry__contains=point).first()
    return area.id if area else None


class Command(BaseCommand):

    help = ('Seed random sample data for testing: highway segments, organizations with their own '
            'service areas and users, incidents and planned events (some awaiting approval), road '
            'conditions, chain-ups and avalanche areas')

    def add_arguments(self, parser):
        parser.add_argument('-n', '--count', type=int, default=100,
                            help='Number of events to create (default 100)')
        parser.add_argument('--seed', type=int, default=None,
                            help='Random seed, for repeatable data')
        parser.add_argument('--pending', type=int, default=None,
                            help='Number of events left awaiting approval (default 10%% of count).  With '
                                 'sample organizations, a quarter each are updates and clears of published '
                                 'events, and the rest new events.')
        parser.add_argument('--segments', type=int, default=DEFAULT_SEGMENTS,
                            help='Number of random highway segments to add first, stored as the Ministry '
                                 f'segments are (default {DEFAULT_SEGMENTS}, 0 for none).  Each is a '
                                 'winding road of a few km inside a service area and listed in it, in runs '
                                 'along highways reused by name or made with ids from '
                                 f'{SAMPLE_ID_START}.  With two or more, one follows another highway\'s '
                                 'segment for a few km and then turns off, so avalanche areas can go on a '
                                 'road two highways share; it copies a Ministry segment when one fits, so '
                                 'that stretch is on a real road on the map, and the command prints where '
                                 'it is.')
        parser.add_argument('--road-conditions', type=int, default=30,
                            help='Number of highway segments given road conditions, as the Road '
                                 'Conditions page saves them (default 30)')
        parser.add_argument('--chain-ups', type=int, default=10,
                            help='Number of chain-ups switched on, as the Chain-ups page does (default 10)')
        parser.add_argument('--avalanche-areas', type=int, default=10,
                            help='Number of avalanche areas, set up as Map settings saves them (default 10).  '
                                 'With two or more, most have an active incident or planned event, which '
                                 'locks them, and at least one has none.')
        parser.add_argument('--organizations', type=int, default=6,
                            help='Number of sample organizations to create (default 6).  Each gets '
                                 'neighbouring service areas no other organization has, an approver '
                                 f'and {SUBMITTERS_PER_ORGANIZATION} submitters, and events go in their '
                                 'areas, created by their members or a sample superuser in no '
                                 'organization.  0 creates none and puts events anywhere, created by '
                                 '--user and --submitter.')
        parser.add_argument('--user-orgs', type=int, default=None,
                            help='Number of the sample organizations whose areas --user creates events '
                                 'in, as a TMCBC Operators member (default 2, or 1 with one organization)')
        parser.add_argument('--user', default=None,
                            help='Username that joins TMCBC Operators and creates some of the sample '
                                 'organizations\' events, or all events without them; first superuser by default')
        parser.add_argument('--submitter', default=None,
                            help='Non-approver username for pending events without sample organizations; '
                                 'first user without approval permission by default')
        parser.add_argument('--clear', action='store_true',
                            help='First delete every event, every avalanche area, every organization, '
                                 'requests to join one, the sample users (usernames starting '
                                 f'{SAMPLE_USER_PREFIX}) and the sample segments and routes (ids from '
                                 f'{SAMPLE_ID_START})')
        parser.add_argument('--sync', action='store_true',
                            help='Sync created events to Open511 (off by default)')

    def handle(self, *args, **options):
        admins = self.grant_admins()

        count = options['count']
        if count < 1:
            raise CommandError('--count must be at least 1')

        pending = count // 10 if options['pending'] is None else options['pending']
        if not 0 <= pending <= count:
            raise CommandError('--pending must be between 0 and --count')

        if min(options['segments'], options['road_conditions'], options['chain_ups'], options['avalanche_areas']) < 0:
            raise CommandError('--segments, --road-conditions, --chain-ups and --avalanche-areas must be 0 or more')

        organization_count = options['organizations']
        if organization_count < 0:
            raise CommandError('--organizations must be 0 or more')

        user_orgs = options['user_orgs']
        if user_orgs is None:
            user_orgs = min(2, organization_count)
        if organization_count and not 0 <= user_orgs <= organization_count:
            raise CommandError('--user-orgs must be between 0 and --organizations')

        random.seed(options['seed'])

        user = self.get_user(options['user'])
        if options['clear'] and user.username.startswith(SAMPLE_USER_PREFIX):
            raise CommandError(f'--clear deletes {user.username}; pass another --user')
        if not organization_count and options['chain_ups'] and not user.is_approver:
            raise CommandError(f'{user.username} is not an approver, so can\'t switch on chain-ups; '
                               'pass --chain-ups 0 or an approver --user')
        if not organization_count and options['avalanche_areas'] and not user.is_superuser:
            raise CommandError(f'{user.username} is not a superuser, so can\'t set up avalanche areas; '
                               'pass --avalanche-areas 0 or a superuser --user')

        impacts = list(TrafficImpact.objects.filter(deleted=False)
                                            .values('id', 'label', 'closed'))

        # DISABLE_EVENT_NOTIFICATIONS keeps sample events from emailing anyone
        # once notifications are on main; until then nothing reads it
        overrides = {'DISABLE_OPEN511_SYNC': not options['sync'], 'DISABLE_EVENT_NOTIFICATIONS': True}
        with override_settings(**overrides), transaction.atomic():
            if options['clear']:
                self.clear()

            self.create_operators_organization([user] + admins)
            self.create_segments(options['segments'])
            segments = self.get_segments()

            if organization_count:
                organizations, outsider = self.create_organizations(organization_count, user, user_orgs, admins)
                self.create_organization_events(organizations, outsider, user, segments, impacts, count, pending)
            else:
                organizations, outsider = [], None
                submitter = self.get_submitter(options['submitter']) if pending else None
                self.create_events(user, submitter, segments, impacts, count, pending)

            self.create_road_conditions(organizations, outsider, user, segments, options['road_conditions'])
            self.create_chain_ups(organizations, outsider, user, options['chain_ups'])
            self.create_avalanche_areas(organizations, outsider, user, segments, impacts, options['avalanche_areas'])

    def grant_admins(self):
        '''
        Make each IDIR in RIDE_ADMIN_IDIRS a superuser, so testers on a PR
        preview or a local stack can sign in as admins.  An IDIR that hasn't
        signed in yet gets an idir__ user with no password, which
        config.adapter links to that IDIR on first sign-in, so only that
        person can use it.

        Returns the users.
        '''

        idirs = {}
        for idir in settings.RIDE_ADMIN_IDIRS:
            idir = idir.strip()
            if idir:
                idirs.setdefault(idir.lower(), idir)
        if not idirs:
            return []

        # Users who already signed in with one of the IDIRs, whatever their username
        signed_in = {}
        for account in SocialAccount.objects.select_related('user').order_by('id'):
            idir = (get_oidc_claims(account).get('idir_username') or '').lower()
            if idir in idirs:
                signed_in.setdefault(idir, account.user)

        users = get_user_model().objects
        admins = []
        for key, idir in idirs.items():
            username = f'idir__{idir}'
            user = signed_in.get(key) or users.filter(username__iexact=username).first()
            if user is None:
                user = users.create_user(username=username)  # no password
                action = 'Created admin'
            else:
                action = 'Made admin' if not (user.is_staff and user.is_superuser) else 'Already admin'

            user.is_staff = True
            user.is_superuser = True
            user.save(update_fields=['is_staff', 'is_superuser'])
            self.stdout.write(f'{action}: {user.username} (IDIR {idir})')
            if not user.is_active:
                self.stderr.write(f'{user.username} is inactive, so can\'t sign in until reactivated')
            admins.append(user)

        return admins

    def get_user(self, username):
        users = get_user_model().objects
        if username:
            user = users.filter(username=username).first()
            if user is None:
                raise CommandError(f'No user named {username}')
            return user

        user = users.filter(is_superuser=True).exclude(username__startswith=SAMPLE_USER_PREFIX).first() or \
            users.first()
        if user is None:
            raise CommandError('No users found; create a user before running this command.')
        return user

    def get_submitter(self, username):
        if username:
            user = self.get_user(username)
            if user.is_approver:
                raise CommandError(f'{username} is an approver; pending events need a non-approver')
            return user

        users = get_user_model().objects.filter(is_active=True, is_superuser=False).order_by('id')
        user = next((user for user in users if not user.is_approver), None)
        if user is None:
            raise CommandError('No non-approver user found for pending events; '
                               'pass --submitter or --pending 0.')
        return user

    def get_segments(self):
        segments = list(Segment.current.filter(geometry__isnull=False)
                                       .select_related('route'))

        # get_route_projection() fails on a route geometry with no points
        empty_routes = {rg.id for rg in RouteGeometry.objects.all()
                        if not any(len(route) for route in rg.routes)}
        if empty_routes:
            self.stdout.write(self.style.WARNING(
                f'Skipping routes with empty geometry: {", ".join(sorted(empty_routes))}'))
            segments = [segment for segment in segments
                        if road_name(segment).replace('Hwy ', '') not in empty_routes]

        if not segments:
            raise CommandError('No segments with geometry found; load segments first.')

        return segments

    def clear(self):
        '''
        Delete every event, every avalanche area, every organization, requests
        to join one, the sample users and the sample segments and routes
        '''

        events = Event.objects.values('id').distinct().count()
        versions = Event.objects.count()
        avalanche_areas = AvalancheArea.objects.values('id').distinct().count()
        organizations = Organization.objects.count()
        requests = Request.objects.filter(request_type=Request.RequestTypes.ADD_TO_ORG)
        request_count = requests.count()
        sample_users = get_user_model().objects.filter(username__startswith=SAMPLE_USER_PREFIX)
        users = sample_users.count()
        segments = sample_segments()
        segment_count = segments.values('id').distinct().count()

        Note.objects.all().delete()
        Event.objects.all().delete()
        AvalancheArea.objects.all().delete()  # all versions, which may name a sample user
        Organization.objects.all().delete()
        requests.delete()  # they name an organization that no longer exists
        try:
            sample_users.delete()
        except ProtectedError as e:
            raise CommandError(f'Sample users still have records, so were not deleted: {e}') from e

        Segment.objects.filter(pk__in=segments.values('pk')).delete()
        Route.objects.filter(id__gte=SAMPLE_ID_START).delete()
        for area in ServiceArea.objects.all():
            kept = [segment_id for segment_id in area.segments if int(segment_id) < SAMPLE_ID_START]
            if kept != area.segments:
                area.segments = kept
                area.routes = area_routes(area)
                area.save()

        self.stdout.write(self.style.WARNING(
            f'Deleted {events} events ({versions} versions), {avalanche_areas} avalanche areas, '
            f'{organizations} organizations, '
            f'{request_count} requests to join an organization, {users} sample users '
            f'and {segment_count} sample segments'))

    def create_segments(self, count):
        '''
        Random highway segments stored as the Ministry ones are, for databases
        with few of them: runs of winding roads inside service areas along
        highways, with increasing mileposts, each listed in its area and
        district.  With two or more, the last follows another highway's
        segment, a Ministry one if one fits, for a few km and then turns off.
        '''

        if not count:
            return

        areas = list(ServiceArea.objects.filter(parent__isnull=False, geometry__isnull=False)
                                        .order_by('sortingOrder', 'id'))
        if not areas:
            self.stdout.write(self.style.WARNING('No service areas to put sample segments in'))
            return

        top = sample_segments().aggregate(top=Max('number'))['top']
        self.next_segment_id = (top or SAMPLE_ID_START - 1) + 1
        top = Route.objects.filter(id__gte=SAMPLE_ID_START).aggregate(top=Max('id'))['top']
        self.next_route_id = (top or SAMPLE_ID_START - 1) + 1
        self.sample_routes = {}
        self.inner_areas = {}

        shared = count > 1
        made = []
        for _ in range(count * LOCATION_ATTEMPTS):
            if len(made) >= count - shared:
                break
            length = min(random.randint(*SEGMENTS_PER_RUN), count - shared - len(made))
            made += self.create_segment_run(random.choice(areas), length)

        if shared:
            segment = self.create_shared_segment(areas, made)
            if segment:
                made.append(segment)
            else:
                self.stdout.write(self.style.WARNING('Found no stretch of highway for two highways to share'))

        if len(made) < count:
            self.stdout.write(self.style.WARNING(f'Only found room for {len(made)} segments'))
        routes = len({segment.route_id for segment in made})
        self.stdout.write(self.style.SUCCESS(f'Created {len(made)} sample segments on {routes} highways'))

    def inner_area(self, area):
        ''' (polygon, prepared polygon) in EPSG:3005 and the polygon in EPSG:4326, a margin inside the area '''

        if area.id not in self.inner_areas:
            polygon = area.geometry.transform(3005, clone=True).buffer(-ROAD_MARGIN)
            self.inner_areas[area.id] = (polygon, polygon.prepared, polygon.transform(4326, clone=True))
        return self.inner_areas[area.id]

    def create_segment_run(self, area, length):
        ''' Up to length segments end to end on a random highway inside the area '''

        polygon, prepared, _ = self.inner_area(area)
        start = point_inside(polygon, prepared)
        if start is None:
            return []

        name = random.choice(HIGHWAY_NAMES)
        heading = random.uniform(0, 360)
        places = random.sample(ROAD_PLACES, length + 1)
        town = {'name': random.choice(TOWN_NAMES), 'direction': random.choice(TOWN_DIRECTIONS),
                'km': random.uniform(2, 40)}
        made = []
        for index in range(length):
            walk = road_walk(prepared, start, heading, random.uniform(*SEGMENT_LENGTH))
            if walk is None:
                break

            coords, heading = walk
            made.append(self.save_sample_segment(lonlat_line(coords), area, name, places[index:index + 2],
                                                 town, not made))
            start = coords[-1]

        return made

    def create_shared_segment(self, areas, made):
        '''
        A segment that follows a few km of a highway segment, on another
        highway, then turns off, or None if no segment has room
        '''

        ministry = list(Segment.current.filter(geometry__isnull=False, route__name__startswith='Highway ')
                                       .annotate(number=Cast('id', IntegerField()))
                                       .filter(number__lt=SAMPLE_ID_START)
                                       .select_related('route'))
        bases = [*random.sample(ministry, min(len(ministry), LOCATION_ATTEMPTS)),
                 *random.sample(made, min(len(made), LOCATION_ATTEMPTS))]
        for base in bases:
            for area in [area for area in areas if area.geometry.intersects(base.geometry)]:
                _, prepared, inner = self.inner_area(area)
                parts = line_parts(base.geometry.intersection(inner))
                if not parts:
                    continue

                part = max(parts, key=lambda line: line.transform(3005, clone=True).length)
                metres = part.transform(3005, clone=True).length
                if metres < SHARED_LENGTH[0]:
                    continue

                shared = min(metres, random.uniform(*SHARED_LENGTH))
                stretch = line_stretch(part, 0, shared / metres)
                stretch.srid = 4326
                (x1, y1), (x2, y2) = stretch.transform(3005, clone=True).coords[-2:]
                heading = math.degrees(math.atan2(x2 - x1, y2 - y1)) + random.choice([-1, 1]) * random.uniform(30, 60)
                walk = road_walk(prepared, (x2, y2), heading, random.uniform(*SEGMENT_LENGTH))
                if walk is None:
                    continue

                line = LineString([*stretch.coords, *lonlat_line(walk[0]).coords[1:]], srid=4326)
                name = random.choice([name for name in HIGHWAY_NAMES if name != base.route.name])
                town = {'name': random.choice(TOWN_NAMES), 'direction': random.choice(TOWN_DIRECTIONS),
                        'km': random.uniform(2, 40)}
                segment = self.save_sample_segment(line, area, name, random.sample(ROAD_PLACES, 2), town, True)
                self.stdout.write(f'{segment.name} (segment {segment.id}) follows {base.route.name} '
                                  f'({base.name}) for {shared / 1000:.1f} km in {area_label(area)}, '
                                  'then turns off')
                return segment

        return None

    def sample_route(self, name):
        ''' The route with this name, made with a sample id if there isn't one, and its last milepost and order '''

        if name not in self.sample_routes:
            route = Route.objects.filter(name=name).first()
            if route is None:
                route = Route.objects.create(id=self.next_route_id, name=name)
                self.next_route_id += 1
            last = Segment.current.filter(route=route).aggregate(mp=Max('secondary_mp'), order=Max('sorting_order'))
            self.sample_routes[name] = {'route': route, 'mp': last['mp'] or 0, 'order': last['order'] or 0}

        return self.sample_routes[name]

    def save_sample_segment(self, line, area, name, ends, town, first):
        '''
        Save a segment along the line, as the Ministry ones are stored, after
        the highway's others; a first one in a run starts a gap further on.
        Lists it in the area and its district.
        '''

        state = self.sample_route(name)
        route = state['route']
        km = line.transform(3005, clone=True).length / 1000
        if first:
            state['mp'] += random.uniform(*RUN_GAP)
        state['order'] += 1
        miles = [round(town['km'] / 1.609), round((town['km'] + km) / 1.609)]
        town['km'] += km

        segment = Segment(
            id=str(self.next_segment_id),
            route=route,
            name=f'{route.name.replace("Highway ", "Hwy ")} - {ends[0]} to {ends[1]}',
            description=f'{route.name}, between {ends[0]} and {ends[1]} '
                        f'({miles[0]} to {miles[1]} miles {town["direction"]} of {town["name"]})',
            sorting_order=state['order'],
            primary_mp=round(state['mp'], 3),
            primary_point=Point(line.coords[0], srid=4326),
            secondary_mp=round(state['mp'] + km, 3),
            secondary_point=Point(line.coords[-1], srid=4326),
            geometry=line,
        )
        segment.save()
        self.next_segment_id += 1
        state['mp'] += km

        # districts list their areas' segments too
        for listing in [area, ServiceArea.objects.get(pk=area.parent_id)]:
            listing.segments.append(int(segment.id))
            listing.routes = area_routes(listing)
            listing.save()
        return segment

    def create_operators_organization(self, members):
        '''
        Create TMCBC Operators, or reuse it, with every service area, and add
        the members.  Its areas overlap the sample organizations' areas.  The
        members join no other: the Users screen shows and saves only a user's
        first organization.
        '''

        organization = Organization.objects.filter(name__iexact=OPERATORS_ORGANIZATION).first()
        if organization is None:
            organization = Organization.objects.create(
                name=OPERATORS_ORGANIZATION, contact_name='Sample contact', contact_id='SAMPLE')

        # not the districts, as the organization form doesn't offer them
        organization.service_areas.add(*ServiceArea.objects.filter(parent__isnull=False))
        organization.users.add(*members)

        usernames = ', '.join(dict.fromkeys(member.username for member in members))
        self.stdout.write(f'{organization.name}: every service area, joined by {usernames}')
        return organization

    def create_organizations(self, count, user, user_orgs, admins=()):
        '''
        Create count organizations, each with a run of neighbouring service
        areas that no other organization has, apart from TMCBC Operators
        (the rest stay unassigned), an approver and submitters.  The user and
        admins (from RIDE_ADMIN_IDIRS) work in the same user_orgs of them, as
        TMCBC Operators members rather than their own.  Also creates a
        superuser in no organization.

        Returns ([{'organization', 'areas', 'approvers', 'submitters'}], superuser).
        '''

        # an organization holding a district can edit in all of its areas
        others = Organization.objects.exclude(name__iexact=OPERATORS_ORGANIZATION)
        held = ServiceArea.objects.filter(organizations__in=others)
        free = list(ServiceArea.objects.filter(parent__isnull=False)
                                       .exclude(geometry=None)
                                       .exclude(id__in=held)
                                       .exclude(parent__in=held)
                                       .select_related('parent'))
        if len(free) < count:
            raise CommandError(f'{count} organizations need a service area each, but only {len(free)} '
                               'have no organization; pass --clear or fewer --organizations.')

        # 2-5 areas each while they last, with the rest left unassigned
        # between and around the runs
        sizes = [1] * count
        spare = len(free) - count
        for index in range(count):
            extra = min(spare, random.randint(1, 4))
            sizes[index] += extra
            spare -= extra

        gaps = [0] * (count + 1)
        for _ in range(spare):
            gaps[random.randrange(count + 1)] += 1

        permission = self.approver_permission()
        names = set(Organization.objects.values_list('name', flat=True))
        usernames = set(get_user_model().objects.filter(username__startswith=SAMPLE_USER_PREFIX)
                                                .values_list('username', flat=True))
        organizations = []
        position = 0
        for index in range(count):
            position += gaps[index]
            areas = free[position:position + sizes[index]]
            position += sizes[index]

            organization = Organization.objects.create(name=self.organization_name(areas[0].parent, names))
            organization.service_areas.set(areas)

            # the approver is the organization's authoritative contact
            approver = self.create_sample_user(usernames, organization, permission)
            organization.contact_name = approver.get_full_name()
            organization.contact_id = approver.username.removeprefix(SAMPLE_USER_PREFIX).upper()
            organization.save()

            organizations.append({
                'organization': organization,
                'areas': areas,
                'approvers': [approver],
                'submitters': [self.create_sample_user(usernames, organization)
                               for _ in range(SUBMITTERS_PER_ORGANIZATION)],
            })

        joined = random.sample(organizations, user_orgs)
        for member in [user] + [admin for admin in admins if admin != user]:
            for entry in joined:
                entry['approvers' if member.is_approver else 'submitters'].append(member)

        # like ministry staff, who can edit events anywhere
        outsider = self.create_sample_user(usernames)
        outsider.is_superuser = True
        outsider.save()

        self.describe_organizations(organizations, outsider, user)
        return organizations, outsider

    def organization_name(self, district, taken):
        ''' A unique name like "Thompson-Nicola Road Services" '''

        names = [f'{district.name} {suffix}'
                 for suffix in random.sample(ORGANIZATION_SUFFIXES, len(ORGANIZATION_SUFFIXES))]
        names = [name for name in names if len(name) <= ORGANIZATION_NAME_LENGTH] or \
            [district.name[:ORGANIZATION_NAME_LENGTH]]
        name = next((name for name in names if name not in taken), None)

        number = 2
        while name is None:
            numbered = f'{names[0][:ORGANIZATION_NAME_LENGTH - len(str(number)) - 1]} {number}'
            name = numbered if numbered not in taken else None
            number += 1

        taken.add(name)
        return name

    def approver_permission(self):
        ''' The permission RIDE's user admin grants approvers '''

        content_type = ContentType.objects.get(app_label='users', model='rideuser')
        permission, _ = Permission.objects.get_or_create(
            codename='approve_ride_events',
            content_type=content_type,
            defaults={'name': 'Can approve ride events'},
        )
        return permission

    def create_sample_user(self, usernames, organization=None, permission=None):
        # a full name no other sample user has, while there are some left
        names = [(first, last) for first in FIRST_NAMES for last in LAST_NAMES]
        taken = {(user.first_name, user.last_name)
                 for user in get_user_model().objects.filter(username__startswith=SAMPLE_USER_PREFIX)}
        first, last = random.choice([name for name in names if name not in taken] or names)
        base = f'{SAMPLE_USER_PREFIX}{first[0]}{last}'.lower()
        username = base
        number = 2
        while username in usernames:
            username = f'{base}{number}'
            number += 1
        usernames.add(username)

        user = get_user_model().objects.create_user(
            username=username,
            email=f'{username.removeprefix(SAMPLE_USER_PREFIX)}@example.com',
            first_name=first,
            last_name=last,
        )
        if organization:
            user.organizations.add(organization)
        if permission:
            user.user_permissions.add(permission)

        return get_user_model().objects.get(pk=user.pk)  # clear permission caches

    def describe_organizations(self, organizations, outsider, user):
        for entry in organizations:
            self.stdout.write(self.style.MIGRATE_HEADING(entry['organization'].name))
            self.stdout.write(f'  Areas: {", ".join(area_label(area) for area in entry["areas"])}')
            for role in ('approvers', 'submitters'):
                members = ', '.join(f'{member.username} ({member.get_full_name() or "no name"})'
                                    for member in entry[role])
                self.stdout.write(f'  {role.title()}: {members}')

        self.stdout.write(f'Superuser in no organization: {outsider.username} ({outsider.get_full_name()})')

        joined = [entry for entry in organizations if user in entry['approvers'] + entry['submitters']]
        self.stdout.write(f'{user.username} works in: '
                          f'{", ".join(entry["organization"].name for entry in joined) or "none"}')

        unassigned = ServiceArea.objects.filter(parent__isnull=False).exclude(
            organizations__in=Organization.objects.exclude(name__iexact=OPERATORS_ORGANIZATION))
        self.stdout.write(f'No sample organization: {", ".join(area_label(area) for area in unassigned) or "none"}')

        self.stdout.write('')

    def area_lines(self, areas, segments):
        '''
        Return {area id: [(segment, part of its line inside the area)]}, so
        event locations can start in a given area.
        '''

        by_id = {segment.id: segment for segment in segments}
        lines = {}
        for area in areas:
            area_segments = [by_id[str(segment_id)] for segment_id in area.segments if str(segment_id) in by_id]
            lines[area.id] = [
                (segment, part)
                for segment in area_segments
                for part in line_parts(segment.geometry.intersection(area.geometry))
                if part.num_points > 1 and part.length > 0
            ]
        return lines

    def area_location(self, area, lines):
        ''' A random location on the area's lines that starts in the area '''

        for _ in range(LOCATION_ATTEMPTS):
            segment, line = random.choice(lines)
            location = self.random_location(segment, line)
            if start_area_id(location[0]) == area.id:
                return location

        raise CommandError(f'No location found in {area_label(area)} after {LOCATION_ATTEMPTS} tries')

    def create_organization_events(self, organizations, outsider, user, segments, impacts, count, pending):
        '''
        Create events in the organizations' service areas, as their members:
        pending events from submitters, events needing approval from
        approvers, and the rest from anyone in the organization.  Some
        published events come from the outsider, a superuser in no
        organization.  A quarter each of the pending events are updates and
        clears of events an approver published.
        '''

        owners = {area.id: entry for entry in organizations for area in entry['areas']}
        lines = self.area_lines([area for entry in organizations for area in entry['areas']], segments)
        areas = [area for entry in organizations for area in entry['areas'] if lines[area.id]]
        skipped = [area_label(area) for entry in organizations for area in entry['areas'] if not lines[area.id]]
        if skipped:
            self.stdout.write(self.style.WARNING(f'No segments to put events on in: {", ".join(skipped)}'))
        if not areas:
            raise CommandError('No segments found in the organizations\' service areas.')

        kinds = ['update'] * (pending // 4) + ['clear'] * (pending // 4)
        kinds += ['new'] * (pending - len(kinds)) + ['published'] * (count - pending)
        random.shuffle(kinds)

        # at least a few pending events where --user can review them
        user_areas = [area for area in areas
                      if user in owners[area.id]['approvers'] + owners[area.id]['submitters']]
        reserved = min(pending, USER_PENDING) if user_areas else 0

        totals = {entry['organization'].pk: {'events': 0, 'pending': 0, 'outside': 0} for entry in organizations}
        for index, kind in enumerate(kinds):
            if kind != 'published' and reserved:
                area = random.choice(user_areas)
                reserved -= 1
            else:
                area = random.choice(areas)
            entry = owners[area.id]
            location = self.area_location(area, lines[area.id])

            if kind == 'published':
                data = self.random_event(location, impacts)
                event = self.save_event(index, data, self.random_creator(entry, outsider, needs_approval(data)))

            elif kind == 'new':
                event = self.save_event(index, self.random_event(location, impacts, major=True),
                                        random.choice(entry['submitters']))

            else:
                # a submitter's change to a major event needs approval
                data = self.random_event(location, impacts, major=True)
                change = self.pending_change(data, kind)
                published = self.save_event(index, data, random.choice(entry['approvers']))
                event = self.save_event(index, change, random.choice(entry['submitters']), published)

            is_pending = kind != 'published'
            if event.approved == is_pending or event.service_area_id != area.id:
                raise CommandError(f'{event.id} was created {"approved" if event.approved else "pending"} '
                                   f'in {area_label(event.service_area) or "no service area"}; expected '
                                   f'{"pending" if is_pending else "approved"} in {area_label(area)}')

            counts = totals[entry['organization'].pk]
            counts['events'] += 1
            counts['pending'] += is_pending
            counts['outside'] += event.user == outsider

        self.stdout.write('')
        for entry in organizations:
            counts = totals[entry['organization'].pk]
            self.stdout.write(f'{entry["organization"].name}: {counts["events"]} events '
                              f'({counts["pending"]} awaiting approval, {counts["outside"]} '
                              'created outside the organization)')
        self.stdout.write(self.style.SUCCESS(
            f'Created {count} events ({pending} awaiting approval: {kinds.count("new")} new, '
            f'{kinds.count("update")} updates, {kinds.count("clear")} clears) '
            f'in {len(organizations)} organizations'))

    def pending_change(self, data, kind):
        ''' A copy of the event data, cleared or with new details '''

        change = copy.deepcopy(data)
        if kind == 'clear':
            change['status'] = 'Inactive'
            return change

        change['additional'] = random.choice(UPDATE_NOTES)
        change['delays'] = {'amount': random.choice([15, 30, 45, 60, 90]), 'unit': 'minutes'}
        if change['timing']['nextUpdate']:
            later = datetime.fromisoformat(change['timing']['nextUpdate']) + timedelta(hours=random.randint(1, 4))
            change['timing']['nextUpdate'] = iso(later)
        return change

    def create_events(self, user, submitter, segments, impacts, count, pending):
        ''' Create events anywhere, as the user, and pending ones as the submitter '''

        # Major events from a non-approver need approval (see
        # EventSerializer.is_automatically_approved)
        pending_indexes = set(random.sample(range(count), pending))
        for index in range(count):
            is_pending = index in pending_indexes
            data = self.random_event(self.random_location(random.choice(segments)), impacts, is_pending)
            self.save_event(index, data, submitter if is_pending else user)

        self.stdout.write(self.style.SUCCESS(f'Created {count} events ({pending} awaiting approval)'))

    def save_event(self, index, data, creator, instance=None, serializer_class=EventSerializer, name=None):
        ''' Create an event, or a new version of instance, as the creator '''

        request = APIRequestFactory().post('/')
        request.user = creator
        serializer = serializer_class(instance, data=data, context={'request': request})
        if not serializer.is_valid():
            raise CommandError(f'{data["type"]} {index + 1} failed validation: {serializer.errors}')

        event = serializer.save()
        change = '' if instance is None else (' cleared' if event.status == 'Inactive' else ' updated')
        self.stdout.write(f'{event.id}  {event.event_type:<14}  {event.severity:<5}  '
                          f'{area_label(event.service_area):<24}  {creator.username:<20}  '
                          f'{name or event.start.get("name", "")}{change}  '
                          f'{"" if event.approved else "(pending approval)"}')
        return event

    def random_creator(self, entry, outsider, approver=False):
        ''' Someone in the organization, an approver if needed, or sometimes the outsider '''

        if outsider and random.random() < OUTSIDE_SHARE:
            return outsider

        return random.choice(entry['approvers'] if approver else entry['approvers'] + entry['submitters'])

    def bulk_event_data(self, event_type, item, next_update):
        '''
        Event data for a segment or chain-up, as the Road Conditions and
        Chain-ups pages send it (frontend getInitialRc / getInitialChainUp,
        with the location and geometry the views add)
        '''

        return {
            'type': event_type,
            'status': 'Active',
            'from_bulk': True,
            'geometry': {'type': 'GeometryCollection', 'geometries': [json.loads(item.geometry.json)]},
            'location': {
                'start': {'coords': list(item.primary_point.coords)},
                'end': {'coords': list(item.secondary_point.coords)} if item.secondary_point else None,
            },
            'details': {'direction': 'Both directions', 'severity': 'Minor', 'category': None, 'situation': 0},
            'impacts': [],
            'restrictions': [],
            'conditions': [],
            'delays': {'amount': 0, 'unit': 'minutes'},
            'timing': {
                'nextUpdate': iso(next_update.astimezone(timezone.utc).replace(microsecond=0)),
                'nextUpdateIsDefault': True,
                'endTime': None,
                'ongoing': True,
                'startTime': None,
                'schedules': [],
            },
            'additional': '',
            'external': {'url': ''},
            'notes': [],
            'meta': {},
        }

    def members(self, entry, approver=False):
        return entry['approvers'] if approver else entry['approvers'] + entry['submitters']

    def bulk_candidates(self, items, organizations, allowed, active):
        '''
        Return [(item, area id, organization entry or None)] for segments or
        chain-ups that start in an organization's area and that its page
        would offer it (allowed), or in any area without organizations.
        Skips items that already have an active event, as the pages do.
        '''

        owners = {area.id: entry for entry in organizations for area in entry['areas']}
        candidates = []
        for item in items:
            if item.pk in active:
                continue

            area_id = start_area_id({'coords': item.primary_point.coords})
            entry = owners.get(area_id)
            if organizations and (entry is None or not allowed(item, entry)):
                continue
            if area_id is not None:
                candidates.append((item, area_id, entry))
        return candidates

    def create_bulk_events(self, kind, candidates, outsider, user, count, approver, build, serializer_class):
        '''
        Save up to count of the candidates.  The first few in --user's areas
        are created by --user, another member and the outsider, so each
        creator filter has one; the rest by random members.
        '''

        mine = [candidate for candidate in candidates
                if candidate[2] and user in self.members(candidate[2])]
        reserved = random.sample(mine, min(len(mine), USER_BULK, count))
        rest = [candidate for candidate in candidates if candidate not in reserved]
        chosen = reserved + random.sample(rest, min(count - len(reserved), len(rest)))

        for index, (item, area_id, entry) in enumerate(chosen):
            if entry is None:
                creator = user
            elif index < len(reserved):
                role = ('user', 'member', 'outsider')[index % 3]
                others = [member for member in self.members(entry, approver) if member != user]
                creator = (user if role == 'user' and (user.is_approver or not approver) else
                           outsider if role == 'outsider' and outsider else
                           random.choice(others))
            else:
                creator = self.random_creator(entry, outsider, approver)

            event = self.save_event(index, build(item), creator, serializer_class=serializer_class, name=item.name)
            if not event.approved or event.service_area_id != area_id:
                raise CommandError(f'{event.id} was created {"approved" if event.approved else "pending"} in '
                                   f'{area_label(event.service_area) or "no service area"}; expected approved in '
                                   f'{area_label(ServiceArea.objects.get(id=area_id))}')

        if len(chosen) < count:
            self.stdout.write(self.style.WARNING(f'Only {len(candidates)} {kind} available'))
        return len(chosen)

    def create_road_conditions(self, organizations, outsider, user, segments, count):
        '''
        Road conditions on segments starting in the organizations' areas, by
        members whose Road Conditions page lists the segment
        '''

        if not count:
            return

        conditions = list(Condition.objects.filter(deleted=False).values('id', 'label'))
        if not conditions:
            raise CommandError('No road conditions found to choose from; load conditions or pass '
                               '--road-conditions 0.')

        def listed(segment, entry):
            # validate_allowed_segments: the segment is in one of the organization's areas' lists
            return any(str(segment_id) == segment.id for area in entry['areas'] for segment_id in area.segments)

        def build(segment):
            data = self.bulk_event_data('ROAD_CONDITION', segment, get_default_next_update())
            data['segment'] = str(segment.uuid)
            data['conditions'] = random.sample(conditions, k=min(len(conditions), random.randint(1, 3)))
            return data

        active = set(Event.objects.filter(event_type='ROAD_CONDITION', latest=True, status='Active')
                                  .values_list('segment_id', flat=True))
        candidates = self.bulk_candidates(segments, organizations, listed, active)
        created = self.create_bulk_events('segments', candidates, outsider, user, count, False, build, RcSerializer)
        self.stdout.write(self.style.SUCCESS(f'Created {created} road conditions'))

    def create_chain_ups(self, organizations, outsider, user, count):
        '''
        Chain-ups switched on in the organizations' areas, by approvers whose
        Chain-ups page lists them
        '''

        if not count:
            return

        def listed(chain_up, entry):
            # ChainUpAPIView lists chain-ups by their area
            return any(area.id == chain_up.area_id for area in entry['areas'])

        def build(chain_up):
            data = self.bulk_event_data('CHAIN_UP', chain_up, get_chainup_next_update())
            data['chainup'] = str(chain_up.uuid)
            return data

        active = set(Event.objects.filter(event_type='CHAIN_UP', latest=True, status='Active')
                                  .values_list('chainup_id', flat=True))
        candidates = self.bulk_candidates(ChainUp.current.filter(geometry__isnull=False), organizations, listed, active)
        created = self.create_bulk_events('chain-ups', candidates, outsider, user, count, True, build,
                                          ChainUpEventSerializer)
        self.stdout.write(self.style.SUCCESS(f'Switched on {created} chain-ups'))

    def create_avalanche_areas(self, organizations, outsider, user, segments, impacts, count):
        '''
        Avalanche areas on highways, each on its own segment, set up by a
        superuser as Map settings saves them: the outsider, in the
        organizations' areas and spread across them, or the user anywhere
        without organizations.  With two or more, most have an active event,
        created by an approver of their organization, and at least one has
        none, so it can be changed.
        '''

        if not count:
            return

        highways = [segment for segment in segments if segment.route.name.startswith('Highway ')]
        if organizations:
            lines = self.area_lines([area for entry in organizations for area in entry['areas']], highways)
            queues = [[(segment, line, area, entry) for area in entry['areas'] for segment, line in lines[area.id]]
                      for entry in organizations]
        else:
            queues = [[(segment, segment.geometry, None, None) for segment in highways]]
        for queue in queues:
            random.shuffle(queue)
        random.shuffle(queues)

        # away from existing areas and active avalanche events, so only the ones with an event here are locked
        existing = AvalancheArea.current.all()
        taken = {
            'names': {area.name for area in existing},
            'lines': [area.geometry.transform(3005, clone=True) for area in existing],
            'segments': set(),
            'events': get_active_avalanche_events(),
        }

        creator = outsider or user
        made = []
        while len(made) < count and any(queues):
            for queue in queues:
                while queue and len(made) < count:
                    segment, line, area, entry = queue.pop()
                    data = self.avalanche_area_data(segment, line, area, taken)
                    if data is None:
                        continue

                    avalanche_area = self.save_avalanche_area(len(made), data, creator)
                    taken['names'].add(avalanche_area.name)
                    taken['lines'].append(avalanche_area.geometry.transform(3005, clone=True))
                    taken['segments'].add(segment.id)
                    made.append((avalanche_area, segment, entry))
                    break

        in_use = random.sample(made, min(round(len(made) * AVALANCHE_EVENT_SHARE), len(made) - 1)) if made else []
        for index, (avalanche_area, segment, entry) in enumerate(in_use):
            self.create_avalanche_event(index, avalanche_area, segment, impacts,
                                        random.choice(entry['approvers']) if entry else creator)

        events = get_active_avalanche_events()
        locked = {area.id for area, _, _ in made if has_active_events(area, events)}
        if locked != {area.id for area, _, _ in in_use}:
            raise CommandError(f'Avalanche areas {sorted(locked)} are locked; expected only the ones given an event: '
                               f'{sorted(area.id for area, _, _ in in_use)}')

        if len(made) < count:
            self.stdout.write(self.style.WARNING(f'Only found room for {len(made)} avalanche areas'))
        organization_count = len({entry['organization'].pk for _, _, entry in made if entry})
        self.stdout.write(self.style.SUCCESS(
            f'Created {len(made)} avalanche areas'
            f'{f" in {organization_count} organizations" if organizations else ""}'
            f'{f", {len(in_use)} of them with an active event" if in_use else ""}'))

    def avalanche_area_data(self, segment, line, area, taken):
        '''
        Avalanche area data for a random stretch of the line, as Map settings
        sends it, or None if the line is too short, the stretch turns back on
        itself or doesn't start in the area (any area without one) or is near a
        taken one.
        '''

        if segment.id in taken['segments']:
            return None

        total = line.transform(3005, clone=True).length
        low, high = AVALANCHE_AREA_LENGTH
        if total < low:
            return None

        length = random.uniform(low, min(high, total))
        offset = random.uniform(0, total - length)
        path = line_stretch(line, offset / total, (offset + length) / total)
        path.srid = 4326
        local = path.transform(3005, clone=True)
        if local.length < MIN_LENGTH_METRES + 100 or turns_back(local) or \
                any(local.distance(other) <= 2 * AVALANCHE_AREA_BUFFER_METRES for other in taken['lines']):
            return None

        first, last = path.coords[0], path.coords[-1]
        area_id = start_area_id({'coords': first})
        if area_id is None or (area and area_id != area.id):
            return None

        # midpoints spread along the stretch, in order
        mids = random.randint(0, 2)
        coords = [first, *(path.interpolate_normalized((index + 1 + random.uniform(-0.3, 0.3)) / (mids + 1)).coords
                           for index in range(mids)), last]
        keys = ['start', *(f'mid{index + 1}' for index in range(mids)), 'end']
        points = [{
            'id': str(uuid.UUID(int=random.getrandbits(128), version=4)),
            'name': name,
            'description': random.choice(AVALANCHE_POINT_NOTES) if random.random() < 0.5 else '',
            'location': avalanche_location(key, segment, point),
        } for key, point, name in zip(keys, coords, random.sample(AVALANCHE_POINT_NAMES, len(coords)))]

        if has_active_events(AvalancheArea(points=points, geometry=path), taken['events']):
            return None

        return {
            'name': self.avalanche_area_name(taken['names']),
            'points': points,
            'geometry': {'type': 'LineString', 'coordinates': [list(coords) for coords in path.coords]},
        }

    def avalanche_area_name(self, taken):
        ''' A name no current avalanche area has, like "Cedar Creek slide path" '''

        names = [f'{place} {kind}' for place in AVALANCHE_AREA_PLACES for kind in AVALANCHE_AREA_KINDS]
        free = [name for name in names if name not in taken]
        name = random.choice(free) if free else None

        number = 2
        while name is None:
            numbered = f'{names[0]} {number}'
            name = numbered if numbered not in taken else None
            number += 1

        return name

    def save_avalanche_area(self, index, data, creator):
        ''' Create an avalanche area as the creator, as AvalancheAreaAPIView does '''

        request = APIRequestFactory().post('/')
        request.user = creator
        serializer = AvalancheAreaSerializer(data=data, context={'request': request})
        if not serializer.is_valid():
            raise CommandError(f'Avalanche area {index + 1} failed validation: {serializer.errors}')

        avalanche_area = serializer.save(user=creator)
        metres = avalanche_area.geometry.transform(3005, clone=True).length
        length = f'{round(metres)}m' if metres < 1000 else f'{metres / 1000:.1f}km'
        self.stdout.write(f'{avalanche_area.id}  {"Avalanche area":<14}  {length:<5}  '
                          f'{area_label(avalanche_area.area):<24}  {creator.username:<20}  '
                          f'{avalanche_area.name}, {avalanche_area.road_name}')
        return avalanche_area

    def create_avalanche_event(self, index, avalanche_area, segment, impacts, creator):
        '''
        An active event between two points of the area, as the Avalanche page
        saves it: incidents and planned events in turn
        '''

        location = stretch_location(segment, avalanche_area.geometry)
        data = self.random_event(location, impacts, event_type=['Incident', 'Planned event'][index % 2],
                                 category='Avalanche')
        data['status'] = 'Active'
        data.pop('last_inactivated', None)

        # the server builds the location and line from the area's points
        points = avalanche_area.points
        first, last = sorted(random.sample(range(len(points)), 2))
        data['location']['avalanche'] = {
            'area': avalanche_area.id, 'start': points[first]['id'], 'end': points[last]['id'],
        }

        # planned events in an area take whole days, in its time zone
        if data['type'] == 'Planned event':
            lng, lat = points[first]['location']['coords'][:2]
            zone = ZoneInfo(tz_finder.timezone_at(lng=lng, lat=lat))
            for field, time in (('startTime', {'hour': 0, 'minute': 0}), ('endTime', {'hour': 23, 'minute': 59})):
                if data['timing'][field]:
                    day = datetime.fromisoformat(data['timing'][field]).astimezone(zone)
                    data['timing'][field] = iso(day.replace(**time).astimezone(timezone.utc))

        event = self.save_event(index, data, creator, name=avalanche_area.name)
        if not event.approved:
            raise CommandError(f'{event.id} was created pending; expected approved')

    def random_event(self, location, impacts, major=False, event_type=None, category=None):
        '''
        Return event data for the location, of a random type and category
        unless given.  Major events are active and may be closures, so need
        an approver.  A few events with an end point are avalanche events; most
        of those are in avalanche areas (see create_avalanche_event).
        '''

        start, end, geometry = location
        event_type = event_type or random.choice(list(SITUATIONS))
        # with a reference location for both ends, as the Avalanche page lists them by those
        if category is None and end and end['nearby'] and random.random() < AD_HOC_AVALANCHE_SHARE:
            category = 'Avalanche'
        category = category or random.choice([name for name in SITUATIONS[event_type] if name != 'Avalanche'])
        now = datetime.now(timezone.utc).replace(minute=0, second=0, microsecond=0)
        status = 'Active' if major or random.random() < 0.9 else 'Inactive'

        if event_type == 'Planned event':
            # as the form: no next update, and active ones haven't ended yet;
            # some go until further notice
            start_time = now + timedelta(days=random.randint(-14, 7))
            ongoing = random.random() < 0.15
            end_time = None if ongoing else max(start_time, now) + timedelta(days=random.randint(1, 14))
            timing = {
                'startTime': iso(start_time),
                'endTime': iso(end_time) if end_time else None,
                'nextUpdate': None,
                'ongoing': ongoing,
            }
        else:
            timing = {
                'startTime': None,
                'endTime': None,
                'nextUpdate': iso(now + timedelta(hours=random.randint(1, 6))),
                'ongoing': False,
            }
        timing.update(schedules=[], nextUpdateIsDefault=False)

        event_impacts = random.sample(impacts, k=min(len(impacts), random.choice([0, 0, 1, 1, 2])))
        closures = [impact for impact in impacts if impact['closed']]
        if major and closures and random.random() < 0.5:
            closure = random.choice(closures)
            if closure not in event_impacts:
                event_impacts.append(closure)

        data = {
            'type': event_type,
            'status': status,
            'geometry': geometry,
            'location': {'start': start, 'end': end},
            'details': {
                'direction': random.choice(DIRECTIONS),
                'severity': 'Major' if major or random.random() < 0.2 else 'Minor',
                'category': category,
                'situation': random.choice(SITUATIONS[event_type][category]),
            },
            'impacts': event_impacts,
            'restrictions': [],
            'conditions': [],
            'delays': {'amount': random.choice([0, 0, 10, 15, 20, 30, 45, 60]), 'unit': 'minutes'},
            'timing': timing,
            'additional': '',
            'external': {'url': ''},
            'notes': [],
        }

        # the app only shows events cleared in the last week
        if status == 'Inactive':
            data['last_inactivated'] = iso(now - timedelta(hours=random.randint(1, 72)))

        return data

    def random_location(self, segment, line=None):
        '''
        Return (start, end, geometry) for a random point or stretch along the
        segment, or the part of it in a service area.  Geometry is ordered
        start point, end point, line, matching events created through the form.
        '''

        if line is None:
            line = segment.geometry

        if random.random() < 0.6:
            point = line.interpolate_normalized(random.random())
            start = location_point('start', segment, point.coords)
            geometry = GeometryCollection(Point(point.coords))
            return start, None, json.loads(geometry.json)

        a, b = sorted(random.uniform(0, 1) for _ in range(2))
        return stretch_location(segment, line_stretch(line, a, b))
