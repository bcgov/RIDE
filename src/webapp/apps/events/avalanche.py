'''
DBC22-7472: events located by two points of an avalanche area rather than by
map pins.  The server builds their location and line from the area.
'''

import copy
import json
import logging
import math

from django.conf import settings
from django.contrib.gis.geos import GeometryCollection, LineString, Point
from django.db.models import Q

import requests
from rest_framework import serializers

from apps.shared import tz_finder

logger = logging.getLogger(__name__)

SAME_POINTS_MESSAGE = 'Start and end points must be different'
OVERLAP_MESSAGE = 'Overlaps an active event ({start} to {end}). Avalanche events can’t overlap.'
NO_AREA_MESSAGE = 'This avalanche area no longer exists'
NO_POINT_MESSAGE = 'Select a point in this avalanche area'
NO_START_MESSAGE = 'Select a start point'
NO_END_MESSAGE = 'Select an end point'
TYPE_MESSAGE = 'Only incidents and planned events can be in an avalanche area'
INACTIVE_MESSAGE = 'Only active events can be linked to an avalanche area or moved to other points'
AREA_CHANGED_MESSAGE = 'This avalanche area changed while saving. Try again.'

# the event types an avalanche area's events can be
AREA_EVENT_TYPES = ['Incident', 'Planned event']

# the event form's location fields (LOCATION_BLANK) that a saved event keeps
LOCATION_DEFAULTS = {
    'alias': None,
    'aliases': [],
    'useAlias': True,
    'other': None,
    'useOther': False,
    'nearby': [],
    'nearbyPending': False,
    'nearbyError': '',
}

# lookups used only while editing a point
EDITING_FIELDS = ['candidates', 'pending']

# points within a metre of each other along an area's line are the same place
SAME_PLACE_METRES = 1

# a vertex this close to a slice's end is left out, so the end isn't doubled
VERTEX_TOLERANCE_METRES = 0.01

# route planner calls are made while saving an event, so don't wait long
ROUTE_PLANNER_TIMEOUT_SECONDS = 10


def line_between(line, a, b):
    '''
    The part of a line between two points on or near it, running from a to b:
    each point projected onto the line, with the line's vertices between them.
    A vertex's distance along the line is summed segment by segment, so a line
    that bends back near itself keeps its vertices.  Distances are in the
    line's units, metres for BC Albers (3005).
    '''

    start, end = line.project(a), line.project(b)
    low, high = sorted((start, end))

    coords = [line.interpolate(low).coords]
    travelled = 0
    for previous, vertex in zip(line.coords, line.coords[1:]):
        travelled += math.dist(previous, vertex)
        if low + VERTEX_TOLERANCE_METRES < travelled < high - VERTEX_TOLERANCE_METRES:
            coords.append(vertex)
    coords.append(line.interpolate(high).coords)

    if end < start:
        coords.reverse()
    return LineString(coords, srid=line.srid)


def area_point(area, point_id):
    return next((point for point in area.points or [] if point.get('id') == point_id), None)


def point_phrase(point):
    ''' The reference location for a point: "{name} ({description})" '''

    name = (point.get('name') or '').strip()
    description = (point.get('description') or '').strip()
    return f'{name} ({description})' if description else name


def point_location(key, point):
    '''
    An event's start or end at an area point: the point's location, with the
    point and its phrase as the only reference location
    '''

    location = {**copy.deepcopy(LOCATION_DEFAULTS), **copy.deepcopy(point.get('location') or {})}
    for field in EDITING_FIELDS:
        location.pop(field, None)

    # points saved without a zone (seed data, older areas) take it from their
    # coordinates, as the map does, so times are entered in local time
    coords = location.get('coords')
    if not location.get('timezone') and isinstance(coords, (list, tuple)) and len(coords) == 2:
        try:
            location['timezone'] = tz_finder.timezone_at(lng=coords[0], lat=coords[1])
        except (TypeError, ValueError):
            pass

    location['point'] = {
        'id': point.get('id'),
        'name': point.get('name'),
        'description': point.get('description') or '',
    }
    location['nearby'] = [{
        'id': f'{key}-avalanche-{point.get("id")}',
        'source': 'avalanche',
        'phrase': point_phrase(point),
    }]
    return location


def area_aliases(area):
    ''' Every alias of the area's roads '''

    aliases = set()
    for point in area.points or []:
        location = point.get('location') or {}
        aliases.update(alias for alias in location.get('aliases') or [] if alias)
        if location.get('alias'):
            aliases.add(location['alias'])
    return aliases


def end_tlids(start, end):
    ''' The road atlas line ids of a location's start and end alone '''

    tlids = {start.get('DIGITAL_ROAD_ATLAS_LINE_ID')}
    if end is not None:
        tlids.add(end.get('DIGITAL_ROAD_ATLAS_LINE_ID'))
    tlids.discard(None)
    return list(tlids)


def find_route_tlids(start, end):
    '''
    The road atlas line ids of a location: the start's, and with an end, the
    end's and those along the route planner's route between them.  None when
    the route planner fails, which is logged, so the caller can choose what
    to keep rather than quietly lose the ids between the ends.
    '''

    tlids = set(end_tlids(start, end))

    if end is not None:
        points = start['coords'] + end['coords']

        payload = {
            'points': ','.join(str(point) for point in points),
            'criteria': 'fastest',
            'distanceUnit': 'km',
            'gdf': 'resource:2.0,',
            'enable': 'tl',
        }
        try:
            response = requests.get(
                settings.ROUTE_PLANNER_API_URL + 'route.json',
                params=payload,
                headers={'apiKey': settings.ROUTE_PLANNER_API_KEY },
                timeout=ROUTE_PLANNER_TIMEOUT_SECONDS)
            if response.ok:
                tlids |= set(response.json()['tlids'])
            else:
                response.raise_for_status()
        except Exception:
            logger.exception(f'Failed to get route between {payload["points"]}')
            return None

    tlids.discard(None)
    return list(tlids)


def route_tlids(start, end):
    ''' As find_route_tlids, but a route planner failure leaves only the start and end ids '''

    tlids = find_route_tlids(start, end)
    return tlids if tlids is not None else end_tlids(start, end)


def build_avalanche_location(area, start_id, end_id, client_start=None, find_tlids=True):
    '''
    The start, end, geometry and tlids of an event between two points of an
    area, in either order.  The start keeps the alias chosen in the form when
    it is one of the area's.  Without find_tlids, as for a preview, the route
    planner isn't called.  Raises a ValidationError keyed by the event's
    avalanche field.
    '''

    if area is None:
        raise serializers.ValidationError({'avalanche_area': [NO_AREA_MESSAGE]})

    errors = {}
    start_point = area_point(area, start_id)
    end_point = area_point(area, end_id)
    if not start_id:
        errors['avalanche_start'] = [NO_START_MESSAGE]
    elif start_point is None:
        errors['avalanche_start'] = [NO_POINT_MESSAGE]
    if not end_id:
        errors['avalanche_end'] = [NO_END_MESSAGE]
    elif end_point is None:
        errors['avalanche_end'] = [NO_POINT_MESSAGE]
    elif start_id == end_id:
        errors['avalanche_end'] = [SAME_POINTS_MESSAGE]
    if errors:
        raise serializers.ValidationError(errors)

    start = point_location('start', start_point)
    end = point_location('end', end_point)
    # the area's name, for users who can't read the areas
    start['point']['area'] = end['point']['area'] = area.name

    alias = client_start.get('alias') if isinstance(client_start, dict) else None
    start['alias'] = alias if isinstance(alias, str) and alias in area_aliases(area) else None
    start['useAlias'] = True
    end['alias'] = None

    srid = area.geometry.srid or 4326
    first = Point(start['coords'], srid=srid)
    last = Point(end['coords'], srid=srid)
    line = line_between(
        area.geometry.transform(3005, clone=True),
        first.transform(3005, clone=True),
        last.transform(3005, clone=True),
    )
    line.transform(srid)
    geometry = GeometryCollection(first, last, line, srid=srid)

    location = {
        'start': start,
        'end': end,
        'geometry': json.loads(geometry.json),
    }
    if find_tlids:
        location['tlids'] = route_tlids(start, end)
    return location


def event_span(event, positions, along):
    '''
    Where an event's start and end lie along its area, lowest first, from the
    positions of the area's points by id.  A point since removed from the area
    is placed by the event's own location, with along.
    '''

    start = positions.get(event.avalanche_start)
    if start is None:
        start = along(event.start)
    end = positions.get(event.avalanche_end)
    if end is None:
        end = along(event.end) if event.end else start
    return sorted((start, end))


def overlapping_event(area, start_id, end_id, exclude_id=None):
    '''
    An active event linked to the area whose stretch overlaps the one between
    the two points, or None; sharing a point counts.  A change awaiting
    approval counts.  Events not linked to the area aren't checked.
    '''

    from apps.events.models import Event

    srid = area.geometry.srid or 4326
    line = area.geometry.transform(3005, clone=True)

    def along(location):
        return line.project(Point(location['coords'], srid=srid).transform(3005, clone=True))

    positions = {point.get('id'): along(point['location']) for point in area.points or []}
    if start_id not in positions or end_id not in positions:
        return None
    low, high = sorted((positions[start_id], positions[end_id]))

    events = Event.objects.filter(avalanche_area=area.id, status='Active', deleted=False)\
                          .filter(Q(latest=True) | Q(latest_approved=True))
    if exclude_id is not None:
        events = events.exclude(id=exclude_id)

    for event in events:
        other_low, other_high = event_span(event, positions, along)
        if low <= other_high + SAME_PLACE_METRES and other_low <= high + SAME_PLACE_METRES:
            return event

    return None
