'''
Query parameters of the Open511 /events resource.

Every filter documented by the original API is supported, with its defaults:
limit, offset, status, severity, jurisdiction, event_type, event_subtype,
created, updated, road_name, area_id, bbox, geography with tolerance, and
in_effect_on. Values are validated and errors raised as Open511Error.
'''
import datetime
import re

from django.contrib.gis.geos import GEOSException, GEOSGeometry, Point, Polygon
from django.db.models import Q
from django.db.models.functions import Coalesce

from apps.events.enums import EVENT_SUBTYPE_GROUPS, EventSubtype, EventType
from apps.events.open511 import (
    DEFAULT_EVENT_TYPE,
    DEFAULT_SEVERITY,
    DEFAULT_ZONEINFO,
    EVENT_TYPE_MAP,
    SEVERITY_MAP,
    get_road_name,
)

from .constants import (
    AREAS_BY_ID,
    DEFAULT_LIMIT,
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

# Situation id -> the Open511 subtype get_event_subtypes gives it (first group wins)
SITUATION_SUBTYPES = {}
for _subtype, _situations in EVENT_SUBTYPE_GROUPS.items():
    for _situation in _situations:
        SITUATION_SUBTYPES.setdefault(int(_situation), _subtype.value)

COMPARISON_LOOKUPS = {'>': 'gt', '>=': 'gte', '<': 'lt', '<=': 'lte'}


def invalid_value(name):
    return Open511Error(
        f"Invalid parameter value: '{name}' value must be one of the pre-defined types.",
        ERROR_INVALID_VALUE,
    )


def type_mismatch(name, expected):
    return Open511Error(f"Data type mismatch: '{name}' must be {expected}", ERROR_TYPE_MISMATCH)


def parse_int(params, name, default):
    value = params.get(name)
    if value is None or value == '':
        return default

    try:
        number = int(value)
    except ValueError:
        raise type_mismatch(name, 'an integer')

    if number < 0:
        raise Open511Error(f"Invalid parameter value: '{name}' must not be negative", ERROR_INVALID_VALUE)

    return number


def parse_pagination(params):
    ''' Return (offset, limit) '''
    limit = parse_int(params, 'limit', DEFAULT_LIMIT)
    if limit > MAX_LIMIT:
        raise Open511Error(
            f"Invalid parameter value: 'limit' must not be greater than {MAX_LIMIT}",
            ERROR_INVALID_VALUE,
        )

    return parse_int(params, 'offset', 0), limit


def parse_datetime(value, name):
    # A literal + in a query string decodes to a space, e.g. in +00:00
    text = value.strip().replace(' ', '+')
    try:
        parsed = datetime.datetime.fromisoformat(text)
    except ValueError:
        raise type_mismatch(name, 'an ISO 8601 date/time')

    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=DEFAULT_ZONEINFO)

    return parsed


def parse_floats(value, name, count):
    parts = value.split(',')
    if len(parts) != count:
        raise type_mismatch(name, f'{count} comma separated numbers')

    try:
        return [float(part) for part in parts]
    except ValueError:
        raise type_mismatch(name, f'{count} comma separated numbers')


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
    apps.events.open511.get_event_subtypes returns
    '''
    q = Q(situation__in=[situation for situation, subtype in SITUATION_SUBTYPES.items() if subtype == value])

    # Situations in no subtype group: PLANNED_EVENT for planned events, otherwise HAZARD
    unmatched = ~Q(situation__in=list(SITUATION_SUBTYPES)) | Q(situation__isnull=True)
    if value == EventSubtype.PLANNED_EVENT.value:
        q |= unmatched & Q(event_type=PLANNED_EVENT)

    elif value == EventSubtype.HAZARD.value:
        q |= unmatched & ~Q(event_type=PLANNED_EVENT)

    return q


def time_q(field, value, name):
    match = re.match(r'^(>=|<=|>|<)?(.+)$', value.strip())
    if not match:
        raise type_mismatch(name, 'an ISO 8601 date/time')

    lookup = COMPARISON_LOOKUPS[match.group(1) or '>=']
    return Q(**{f'{field}__{lookup}': parse_datetime(match.group(2), name)})


def area_q(value):
    name = AREAS_BY_ID.get(value)
    if name is None:
        return Q(pk__in=[])

    district = name.removesuffix(' District')
    return Q(service_area__parent__name=district) | Q(service_area__parent__isnull=True, service_area__name=district)


def bbox_q(value):
    xmin, ymin, xmax, ymax = parse_floats(value, 'bbox', 4)
    if xmin >= xmax or ymin >= ymax:
        raise Open511Error(
            "Invalid parameter value: 'bbox' must be xmin,ymin,xmax,ymax",
            ERROR_INVALID_VALUE,
        )

    return Q(geometry__intersects=Polygon.from_bbox((xmin, ymin, xmax, ymax)))


def parse_point(value):
    '''
    A WKT point. The original API documents latitude first,
    e.g. POINT(49.315059 -123.138925); longitude first is accepted too, since
    every BC longitude is outside the range of a latitude.
    '''
    try:
        geometry = GEOSGeometry(value.strip().replace('+', ' '))
    except (GEOSException, ValueError, TypeError):
        geometry = None

    if geometry is None or geometry.geom_type != 'Point':
        raise type_mismatch('geography', 'a WKT POINT, e.g. POINT(49.315059 -123.138925)')

    x, y = geometry.coords
    if abs(x) <= 90 and abs(y) > 90:
        x, y = y, x

    return Point(x, y, srid=4326)


def geography_q(geography, tolerance):
    if not geography or tolerance in (None, ''):
        raise Open511Error(
            "Invalid parameter value: 'geography' and 'tolerance' must be used together",
            ERROR_INVALID_VALUE,
        )

    point = parse_point(geography)
    try:
        metres = float(tolerance)
    except ValueError:
        raise type_mismatch('tolerance', 'a number')

    if metres < 0:
        raise Open511Error("Invalid parameter value: 'tolerance' must not be negative", ERROR_INVALID_VALUE)

    # Buffer in metres in BC Albers, then back to WGS84 to use the spatial index
    area = point.transform(3005, clone=True).buffer(min(metres, MAX_TOLERANCE))
    area.transform(4326)
    return Q(geometry__intersects=area)


def in_effect_on_q(value):
    parts = [part for part in value.split(',') if part.strip()]
    if len(parts) not in (1, 2):
        raise type_mismatch('in_effect_on', 'one or two comma separated ISO 8601 date/times')

    start = parse_datetime(parts[0], 'in_effect_on')
    end = parse_datetime(parts[-1], 'in_effect_on')
    if end < start:
        raise Open511Error(
            "Invalid parameter value: 'in_effect_on' end must not be before its start",
            ERROR_INVALID_VALUE,
        )

    # The event's interval runs from its start (or creation) to its end, if any
    return Q(effective_start__lte=end) & (Q(end_time__isnull=True) | Q(end_time__gte=start))


def filter_events(queryset, params):
    ''' Apply the database filters in `params` to an Event queryset '''
    queryset = queryset.filter(status_q(params.get('status')))

    jurisdiction = params.get('jurisdiction')
    if jurisdiction and jurisdiction != JURISDICTION_ID:
        return queryset.none()

    severity = params.get('severity')
    if severity:
        if severity not in SEVERITIES:
            raise invalid_value('severity')
        queryset = queryset.filter(mapped_value_q('severity', SEVERITY_MAP, DEFAULT_SEVERITY, severity))

    event_type = params.get('event_type')
    if event_type:
        if event_type not in EVENT_TYPES:
            raise invalid_value('event_type')
        queryset = queryset.filter(mapped_value_q('event_type', EVENT_TYPE_MAP, DEFAULT_EVENT_TYPE, event_type))

    event_subtype = params.get('event_subtype')
    if event_subtype:
        if event_subtype not in EVENT_SUBTYPES:
            raise invalid_value('event_subtype')
        queryset = queryset.filter(event_subtype_q(event_subtype))

    if params.get('created'):
        queryset = queryset.filter(time_q('created', params['created'], 'created'))

    if params.get('updated'):
        queryset = queryset.filter(time_q('last_updated', params['updated'], 'updated'))

    if params.get('area_id'):
        queryset = queryset.filter(area_q(params['area_id']))

    if params.get('bbox'):
        queryset = queryset.filter(bbox_q(params['bbox']))

    if params.get('geography') or params.get('tolerance'):
        queryset = queryset.filter(geography_q(params.get('geography'), params.get('tolerance')))

    if params.get('in_effect_on'):
        queryset = queryset.annotate(effective_start=Coalesce('start_time', 'created'))
        queryset = queryset.filter(in_effect_on_q(params['in_effect_on']))

    return queryset


def filter_road_name(events, road_name):
    '''
    Events whose Open511 road name is `road_name`, ignoring case. The name is
    derived from several location fields and a list of accepted roads, so this
    runs on loaded events rather than in the database.
    '''
    target = road_name.strip().lower()
    return [event for event in events if get_road_name(event).lower() == target]


# Chain-ups are never published to Open511
EXCLUDED_EVENT_TYPES = [EventType.CHAIN_UP]
