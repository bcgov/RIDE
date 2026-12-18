'''
Query parameters of the Open511 /events resource.

Every filter documented by the original API is supported, with its defaults:
limit, offset, status, severity, jurisdiction, event_type, event_subtype,
created, updated, road_name, area_id, bbox, geography with tolerance, and
in_effect_on. As in the original, severity, event_type, event_subtype,
area_id and road_name take a comma separated list of values and match any of
them, and values are case sensitive, except road_name, which ignores case.
Invalid values raise Open511Error.
'''
import datetime
import math
import re

from django.contrib.gis.gdal import GDALException
from django.contrib.gis.geos import GEOSException, GEOSGeometry, Point, Polygon
from django.db.models import Case, CharField, F, Q, Value, When
from django.db.models.fields.json import KT
from django.db.models.functions import Coalesce, Replace
from django.db.models.lookups import In

from apps.events.enums import EVENT_SUBTYPE_GROUPS, NULL_SUBTYPE_SITUATIONS, EventSubtype, EventType
from apps.events.open511 import (
    DEFAULT_EVENT_TYPE,
    DEFAULT_SEVERITY,
    DEFAULT_ZONEINFO,
    EVENT_TYPE_MAP,
    ROAD_NAME_KEYS,
    SEVERITY_MAP,
    accepted_roads,
)
from apps.segments.models import Route

from .constants import (
    AREAS_BY_ID,
    DEFAULT_LIMIT,
    ERROR_INVALID_COORDINATES,
    ERROR_INVALID_VALUE,
    ERROR_TYPE_MISMATCH,
    EVENT_SUBTYPES,
    EVENT_TYPES,
    JURISDICTION_ID,
    MAX_LIMIT,
    MAX_TOLERANCE,
    SEVERITIES,
    STATUS_ACTIVE,
    STATUS_ARCHIVED,
    STATUSES,
)
from .errors import Open511Error

PLANNED_EVENT = 'Planned event'
MAX_OFFSET = 2 ** 31
ONE_SECOND = datetime.timedelta(seconds=1)
OTHER_ROADS = 'Other Roads'

# Chain-ups were never published to Open511
EXCLUDED_EVENT_TYPES = [EventType.CHAIN_UP]

# Situation id -> the Open511 subtype get_event_subtypes gives it (first group wins)
SITUATION_SUBTYPES = {}
for _subtype, _situations in EVENT_SUBTYPE_GROUPS.items():
    for _situation in _situations:
        SITUATION_SUBTYPES.setdefault(int(_situation), _subtype.value)

# Ferry situations RIDE sent Open511, and so the API serves, with no subtype
NO_SUBTYPE_SITUATIONS = [int(_situation) for _situation in NULL_SUBTYPE_SITUATIONS]

MAX_UTC_OFFSET = datetime.timedelta(hours=16)
AREA_ID_PATTERN = re.compile(r'^[^/\s]+/\d+$', re.ASCII)


def plain_number_text(value):
    '''
    `value` stripped, or None if it holds anything but ASCII: Python's int() and
    float() also take 1_000 and other scripts' digits, which the original API
    rejected
    '''
    text = value.strip() if isinstance(value, str) else ''
    return text if text.isascii() and '_' not in text else None


def parse_integer_text(value):
    ''' The integer in `value`, or None if it isn't one '''
    text = plain_number_text(value)
    try:
        return int(text) if text is not None else None
    except ValueError:
        return None


def parse_decimal_text(value):
    ''' The number in `value`, or NaN if it isn't one '''
    text = plain_number_text(value)
    try:
        return float(text) if text is not None else math.nan
    except ValueError:
        return math.nan


def invalid_value(name):
    return Open511Error(
        f"Invalid parameter value: '{name}' value must be one of the pre-defined types.",
        ERROR_INVALID_VALUE,
    )


def type_mismatch(name, expected):
    return Open511Error(f"Data type mismatch: '{name}' must be {expected}", ERROR_TYPE_MISMATCH)


def parse_list(value):
    ''' The distinct non-empty values of a comma separated list, in order '''
    return list(dict.fromkeys(part.strip() for part in value.split(',') if part.strip()))


def parse_choices(params, name, choices):
    ''' A comma separated list of values from `choices`, or None when absent '''
    values = parse_list(params.get(name) or '')
    if not values:
        return None

    if any(value not in choices for value in values):
        raise invalid_value(name)

    return values


def any_of(qs):
    combined = Q(pk__in=[])
    for q in qs:
        combined |= q

    return combined


def parse_int(params, name, default):
    value = params.get(name)
    if value is None or value.strip() == '':
        return default

    number = parse_integer_text(value)
    if number is None:
        raise type_mismatch(name, 'an integer')

    if number < 0:
        raise Open511Error(f"Invalid parameter value: '{name}' must not be negative", ERROR_INVALID_VALUE)

    return number


def parse_pagination(params):
    '''
    Return (offset, limit). As in the original API, a negative offset is the
    first page; an offset past any possible result is capped so it can't
    overflow the query.
    '''
    limit = parse_int(params, 'limit', DEFAULT_LIMIT)
    if limit > MAX_LIMIT:
        raise Open511Error(f"Limit out of acceptable range: 'limit' cannot exceed {MAX_LIMIT}", ERROR_INVALID_VALUE)
    if limit < 1:
        raise Open511Error("Invalid parameter value: 'limit' must be at least 1", ERROR_INVALID_VALUE)

    value = params.get('offset')
    if value is None or value.strip() == '':
        return 0, limit

    offset = parse_integer_text(value)
    if offset is None:
        raise type_mismatch('offset', 'an integer')

    return min(max(offset, 0), MAX_OFFSET), limit


def invalid_date(name):
    return Open511Error(
        f"Invalid parameter value: '{name}' date is not valid or in ISO-8601 format.",
        ERROR_INVALID_VALUE,
    )


def parse_datetime(value, name):
    # A literal + in a query string decodes to a space, e.g. in +00:00
    text = value.strip().replace(' ', '+')
    try:
        parsed = datetime.datetime.fromisoformat(text)
    except ValueError:
        raise invalid_date(name)

    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=DEFAULT_ZONEINFO)

    # Postgres only takes offsets under 16 hours, in whole seconds
    offset = parsed.utcoffset()
    if abs(offset) >= MAX_UTC_OFFSET or offset.microseconds:
        raise invalid_date(name)

    return parsed


def parse_number(value, name):
    number = parse_decimal_text(value)
    if not math.isfinite(number):
        raise type_mismatch(name, 'a number')

    return number


def mapped_value_q(field, mapping, default, value):
    '''
    Q for rows whose `field` maps to `value` through `mapping`, where values
    missing from the mapping (including null) map to `default`.
    '''
    q = Q(**{f'{field}__in': [key for key, mapped in mapping.items() if mapped == value]})
    if value == default:
        q |= ~Q(**{f'{field}__in': list(mapping)}) | Q(**{f'{field}__isnull': True})

    return q


def status_q(value):
    value = value or STATUS_ACTIVE
    if value not in STATUSES:
        raise invalid_value('status')

    if value == STATUS_ACTIVE:
        return Q(status='Active')

    if value == STATUS_ARCHIVED:
        return Q(status='Inactive')

    return Q()


def event_subtype_q(value):
    '''
    Events whose served subtype is `value`: the first one
    apps.events.open511.get_event_subtypes returns. Events it gives no
    subtype match no value
    '''
    q = Q(situation__in=[
        situation for situation, subtype in SITUATION_SUBTYPES.items()
        if subtype == value and situation not in NO_SUBTYPE_SITUATIONS
    ])

    # Situations in no subtype group: PLANNED_EVENT for planned events, otherwise HAZARD
    grouped = list(SITUATION_SUBTYPES) + NO_SUBTYPE_SITUATIONS
    unmatched = ~Q(situation__in=grouped) | Q(situation__isnull=True)
    if value == EventSubtype.PLANNED_EVENT.value:
        q |= unmatched & Q(event_type=PLANNED_EVENT)

    elif value == EventSubtype.HAZARD.value:
        q |= unmatched & ~Q(event_type=PLANNED_EVENT)

    return q


def time_q(field, value, name):
    '''
    Compare at whole seconds, the precision events are served (and were
    published) with. Without an operator the time must match exactly.
    '''
    match = re.match(r'^(>=|<=|>|<|=)?(.+)$', value.strip())
    if not match:
        raise invalid_date(name)

    start = parse_datetime(match.group(2), name).replace(microsecond=0)
    try:
        end = start + ONE_SECOND
    except OverflowError:
        # The last second Python can represent: nothing comes after it
        end = None

    operator = match.group(1)
    if operator == '>':
        return Q(**{f'{field}__gte': end}) if end else Q(pk__in=[])
    if operator == '>=':
        return Q(**{f'{field}__gte': start})
    if operator == '<':
        return Q(**{f'{field}__lt': start})
    if operator == '<=':
        return Q(**{f'{field}__lt': end}) if end else Q()

    return Q(**{f'{field}__gte': start}) & (Q(**{f'{field}__lt': end}) if end else Q())


def area_q(value):
    ''' Events in any of a comma separated list of area ids, e.g. drivebc.ca/10,drivebc.ca/11 '''
    qs = []
    for area_id in parse_list(value):
        if not AREA_ID_PATTERN.match(area_id):
            raise type_mismatch('area_id', "of the format '<domain>/<999>'")

        name = AREAS_BY_ID.get(area_id)
        if name:
            district = name.removesuffix(' District')
            qs.append(Q(service_area__parent__name=district)
                      | Q(service_area__parent__isnull=True, service_area__name=district))

    return any_of(qs)


def bbox_q(value):
    parts = value.split(',')
    if len(parts) != 4:
        raise Open511Error("Invalid parameter value: 'bbox' must have four coordinates", ERROR_INVALID_COORDINATES)

    x1, y1, x2, y2 = [parse_number(part, 'bbox') for part in parts]
    # As in the original API, the corners may come in either order
    xmin, xmax = sorted((x1, x2))
    ymin, ymax = sorted((y1, y2))
    if xmin == xmax or ymin == ymax or not (-180 <= xmin and xmax <= 180 and -90 <= ymin and ymax <= 90):
        raise Open511Error(
            "Invalid parameter value: 'bbox' must be min longitude,min latitude,max longitude,max latitude",
            ERROR_INVALID_COORDINATES,
        )

    return Q(geometry__intersects=Polygon.from_bbox((xmin, ymin, xmax, ymax)))


def parse_point(value):
    '''
    A WKT point. The original API documents latitude first,
    e.g. POINT(49.315059 -123.138925); longitude first is accepted too, since
    every BC longitude is outside the range of a latitude.
    '''
    try:
        geometry = GEOSGeometry(value.strip())
    except (GEOSException, GDALException, ValueError, TypeError, KeyError):
        # KeyError: GEOS reads curves (CIRCULARSTRING etc.), which Django has no class for
        geometry = None

    if geometry is None or geometry.geom_type != 'Point' or geometry.empty or geometry.hasz:
        raise type_mismatch('geography', 'a WKT POINT, e.g. POINT(49.315059 -123.138925)')

    x, y = geometry.coords
    if abs(x) <= 90 and abs(y) > 90:
        x, y = y, x

    if not (math.isfinite(x) and math.isfinite(y) and -180 <= x <= 180 and -90 <= y <= 90):
        raise Open511Error("Invalid parameter value: 'geography' is outside the world", ERROR_INVALID_COORDINATES)

    return Point(x, y, srid=4326)


def geography_q(geography, tolerance):
    point = parse_point(geography)
    metres = parse_decimal_text(tolerance)
    if not math.isfinite(metres):
        raise Open511Error("Invalid parameter value: 'tolerance' must be numeric.", ERROR_INVALID_VALUE)
    if metres < 0:
        raise Open511Error("Invalid parameter value: 'tolerance' must not be negative", ERROR_INVALID_VALUE)

    # Buffer in metres in BC Albers, then back to WGS84 to use the spatial index
    if metres == 0:
        # A point buffered by nothing is empty and would match nothing
        return Q(geometry__intersects=point)

    try:
        area = point.transform(3005, clone=True).buffer(min(metres, MAX_TOLERANCE))
        area.transform(4326)
    except (GEOSException, GDALException):
        raise Open511Error("Invalid parameter value: 'geography' is outside the jurisdiction", ERROR_INVALID_COORDINATES)

    return Q(geometry__intersects=area)


def in_effect_on_q(value):
    parts = [part for part in value.split(',') if part.strip()]
    if len(parts) not in (1, 2):
        raise Open511Error(
            "Invalid parameter value: 'in_effect_on' must be one or two comma separated ISO-8601 dates.",
            ERROR_INVALID_VALUE,
        )

    try:
        start = parse_datetime(parts[0], 'in_effect_on')
        end = parse_datetime(parts[-1], 'in_effect_on')
    except Open511Error:
        # The original worded this one differently from created and updated
        raise Open511Error(
            "Invalid parameter value: 'in_effect_on' date is not in valid ISO-8601 format.",
            ERROR_INVALID_VALUE,
        )
    if end < start:
        raise Open511Error(
            "Invalid parameter value: 'in_effect_on' end must not be before its start",
            ERROR_INVALID_VALUE,
        )

    # The event's interval runs from its start (or creation) to its end, if any
    return Q(effective_start__lte=end) & (Q(end_time__isnull=True) | Q(end_time__gte=start))


def served_road_name():
    '''
    The road name apps.events.open511.get_road_name serves, as SQL, so
    road_name can be filtered and paged in the database: the first location
    name that is an accepted road once Hwy is read as Highway, else the route
    of a bulk road condition's segment, else Other Roads.
    '''
    accepted = sorted(accepted_roads)
    whens = []
    for key in ROAD_NAME_KEYS:
        candidate = Replace(KT(f'start__{key}'), Value('Hwy'), Value('Highway'), output_field=CharField())
        whens.append(When(In(candidate, accepted), then=candidate))

    whens.append(When(Q(event_type=EventType.ROAD_CONDITION, segment__isnull=False), then=F('segment__route__name')))
    return Case(*whens, default=Value(OTHER_ROADS), output_field=CharField())


def filter_road_names(queryset, value):
    '''
    Events served with any of a comma separated list of road names, ignoring
    case. Case is compared in Python, as the original did, against every name
    an event can be served with; the database then matches those exactly.
    '''
    wanted = {name.lower() for name in parse_list(value)}
    servable = {*accepted_roads, OTHER_ROADS, *Route.objects.values_list('name', flat=True)}
    names = sorted(name for name in servable if name.lower() in wanted)
    return queryset.alias(open511_road_name=served_road_name()).filter(open511_road_name__in=names)


def jurisdiction_matches(jurisdiction):
    '''
    Whether events of `jurisdiction` can match: any when it is absent. Ids are
    lower case domains; the original rejected others, and found nothing for
    unknown ones.
    '''
    if not jurisdiction or jurisdiction == JURISDICTION_ID:
        return True

    if jurisdiction != jurisdiction.lower():
        raise Open511Error(
            f"Invalid parameter value: '{jurisdiction}' is not a valid jurisdiction.",
            ERROR_INVALID_VALUE,
        )
    return False


def value_filters(params):
    ''' Q objects for the severity, event_type and event_subtype lists '''
    severities = parse_choices(params, 'severity', SEVERITIES)
    if severities:
        yield any_of(mapped_value_q('severity', SEVERITY_MAP, DEFAULT_SEVERITY, value) for value in severities)

    event_types = parse_choices(params, 'event_type', EVENT_TYPES)
    if event_types:
        yield any_of(mapped_value_q('event_type', EVENT_TYPE_MAP, DEFAULT_EVENT_TYPE, value) for value in event_types)

    event_subtypes = parse_choices(params, 'event_subtype', EVENT_SUBTYPES)
    if event_subtypes:
        yield any_of(event_subtype_q(value) for value in event_subtypes)


def place_filters(params):
    ''' Q objects for area_id, bbox, and geography with tolerance '''
    if params.get('area_id'):
        yield area_q(params['area_id'])

    if params.get('bbox'):
        yield bbox_q(params['bbox'])

    # As in the original API, tolerance without geography is ignored
    if params.get('geography'):
        if not params.get('tolerance'):
            raise Open511Error(
                "Missing parameter value: 'tolerance' must be specified with 'geography' filter.",
                ERROR_INVALID_COORDINATES,
            )
        yield geography_q(params['geography'], params['tolerance'])


def time_filters(params):
    ''' Q objects for created and updated '''
    if params.get('created'):
        yield time_q('created', params['created'], 'created')

    if params.get('updated'):
        yield time_q('last_updated', params['updated'], 'updated')


def filter_events(queryset, params):
    ''' Apply the database filters in `params` to an Event queryset '''
    queryset = queryset.filter(status_q(params.get('status')))
    # Every value is checked before an unknown jurisdiction empties the list,
    # so a bad value is an error whatever the jurisdiction
    qs = [*value_filters(params), *time_filters(params), *place_filters(params)]
    in_effect_on = in_effect_on_q(params['in_effect_on']) if params.get('in_effect_on') else None
    if not jurisdiction_matches(params.get('jurisdiction')):
        return queryset.none()

    for q in qs:
        queryset = queryset.filter(q)

    if in_effect_on is not None:
        queryset = queryset.annotate(effective_start=Coalesce('start_time', 'created'))
        queryset = queryset.filter(in_effect_on)

    if parse_list(params.get('road_name') or ''):
        queryset = filter_road_names(queryset, params['road_name'])

    return queryset


def page(queryset, rows, offset, limit):
    '''
    Up to `limit` events from `offset`, loaded from `rows`, and whether there
    are more after them.

    The page's event ids are found first and its rows loaded after, so a deep
    offset sorts only ids rather than every skipped event in full, which
    spilled to disk. Ids rather than versions are loaded, so an event approved
    again in between is served as its new version if `rows` (the same filters,
    unordered) still matches it, and left out if not.
    '''
    ids = list(queryset.values_list('id', flat=True)[offset:offset + limit + 1])
    events = {event.id: event for event in rows.filter(id__in=ids[:limit])}
    return [events[event_id] for event_id in ids[:limit] if event_id in events], len(ids) > limit
