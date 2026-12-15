import datetime
import struct

from rest_framework import serializers

from apps.events.open511 import (
    DEFAULT_ZONEINFO,
    build_event_description,
    get_area_name,
    get_coordinates,
    get_event_subtypes,
    get_event_type,
    get_primary_geometry,
    get_road_delay,
    get_road_from,
    get_road_name,
    get_road_state,
    get_severity,
    normalize_direction,
    normalize_status,
)

from .constants import AREAS_BY_NAME, JURISDICTION_ID, absolute_url, area_id, geonames_url, path


def plain_numbers(value):
    ''' Coordinates with whole numbers as integers, as the original wrote them (55, not 55.0) '''
    if isinstance(value, (list, tuple)):
        return [plain_numbers(v) for v in value]
    if isinstance(value, float) and value.is_integer():
        return int(value)
    return value


WKB_POINT = 1
WKB_LINESTRING = 2


def coordinates(event, geometry):
    '''
    get_coordinates, but a 2D point or line is read from its WKB in one pass:
    reading each vertex through GEOS took about a third of a 500 event page.
    '''
    if geometry is None or geometry.empty or geometry.hasz:
        return get_coordinates(event, geometry)

    wkb = bytes(geometry.wkb)
    order = '<' if wkb[0] == 1 else '>'
    (kind,) = struct.unpack_from(f'{order}I', wkb, 1)
    if kind == WKB_POINT:
        return list(struct.unpack_from(f'{order}2d', wkb, 5))

    if kind == WKB_LINESTRING:
        (count,) = struct.unpack_from(f'{order}I', wkb, 5)
        values = struct.unpack_from(f'{order}{2 * count}d', wkb, 9)
        return [list(values[i:i + 2]) for i in range(0, 2 * count, 2)]

    return get_coordinates(event, geometry)


def format_timestamp(value):
    ''' 2026-07-14T14:44:12-07:00, in the jurisdiction's timezone '''
    return value.astimezone(DEFAULT_ZONEINFO).isoformat(timespec='seconds')


def format_interval_time(value):
    ''' 2026-07-14T21:44, in UTC to the minute '''
    return value.astimezone(datetime.timezone.utc).strftime('%Y-%m-%dT%H:%M')


def event_id(event):
    return f'{JURISDICTION_ID}/{event.id}'


def event_path(event):
    return path(f'events/{event_id(event)}')


class Open511EventSerializer(serializers.Serializer):
    '''
    Read only serializer for an approved RIDE event in the Open511 format.

    Context:
      request: used to build the absolute `url` and `jurisdiction_url`
      closed_impact_ids: ids (as strings) of every TrafficImpact that closes the road, so
        road state needs no query per event
    '''

    def absolute_url(self, relative_path):
        return absolute_url(self.context.get('request'), relative_path)

    def get_schedule(self, event):
        start = format_interval_time(event.start_time or event.created)
        end = format_interval_time(event.end_time) if event.end_time else ''
        return {'intervals': [f'{start}/{end}']}

    def get_geography(self, event):
        geometry = get_primary_geometry(event)
        return {
            'type': geometry.geom_type if geometry else 'Point',
            'coordinates': plain_numbers(coordinates(event, geometry)),
        }

    def get_roads(self, event):
        road = {
            'name': get_road_name(event),
            'from': get_road_from(event),
            'direction': normalize_direction(event.direction),
            'state': get_road_state(event, self.context.get('closed_impact_ids')),
        }

        delay = get_road_delay(event)
        if delay:
            road['+delay'] = delay

        return [road]

    def get_areas(self, event):
        name = get_area_name(event)
        if name in AREAS_BY_NAME:
            number, geonames_id = AREAS_BY_NAME[name]
            return [{'url': geonames_url(geonames_id), 'name': name, 'id': area_id(number)}]

        # The original API always listed one area, with blank values when the
        # event had none
        return [{'url': '', 'name': name or '', 'id': area_id('')}]

    def to_representation(self, event):
        ivr_message = event.ivr or build_event_description(event, ivr=True)
        event_type = get_event_type(event.event_type)

        return {
            'jurisdiction_url': self.absolute_url(path('jurisdiction')),
            'url': self.absolute_url(event_path(event)),
            'id': event_id(event),
            'headline': event_type,
            'status': normalize_status(event.status).value,
            'created': format_timestamp(event.created),
            'updated': format_timestamp(event.last_updated),
            'description': ivr_message,
            '+ivr_message': ivr_message,
            '+linear_reference_km': 0,
            'schedule': self.get_schedule(event),
            'event_type': event_type,
            # For most planned events the push sends the situation's subtype, then
            # PLANNED_EVENT. Open511 served one of them, usually the first, with
            # no rule we could find, so this serves the first (see the README).
            # Ferry situations the push sends with no subtype get an empty list
            'event_subtypes': get_event_subtypes(event)[:1],
            'severity': get_severity(event.severity),
            'geography': self.get_geography(event),
            'roads': self.get_roads(event),
            'areas': self.get_areas(event),
        }
