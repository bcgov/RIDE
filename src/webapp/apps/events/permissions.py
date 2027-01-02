from django.contrib.gis.geos import Point
from rest_framework import permissions

from apps.events.avalanche import area_point
from apps.organizations.models import ServiceArea
from apps.segments.models import AvalancheArea


def get_user_service_areas(user):
    if user.is_superuser:
        return ServiceArea.objects.all()

    return ServiceArea.objects.filter(
        organizations__in=user.organizations.all()
    ).distinct()


def coords_from_start(start):
    if not isinstance(start, dict):
        return None
    coords = start.get('coords')
    if (
        not isinstance(coords, (list, tuple))
        or len(coords) < 2
    ):
        return None
    try:
        return float(coords[0]), float(coords[1])
    except (TypeError, ValueError):
        return None


def avalanche_start_coords(request_data, instance=None):
    """
    DBC22-7472: the start point's coordinates for an event linked to an
    avalanche area, as the serializer builds its location: `location.avalanche`
    from the client payload, with keys not sent taken from the saved `instance`.
    None when the event isn't linked or the area or point is gone, or when it
    won't be active, as the serializer then doesn't build it from the area.
    """

    if not isinstance(request_data, dict):
        return None

    status = request_data.get('status') or getattr(instance, 'status', None) or 'Active'
    if status != 'Active':
        return None

    location = request_data.get('location')
    sent = location.get('avalanche') if isinstance(location, dict) else None
    sent = sent if isinstance(sent, dict) else {}

    area_id = sent['area'] if 'area' in sent else getattr(instance, 'avalanche_area', None)
    start_id = sent['start'] if 'start' in sent else getattr(instance, 'avalanche_start', None)
    if not area_id or not start_id:
        return None

    area = AvalancheArea.current.filter(id=str(area_id)).first()
    point = area_point(area, start_id) if area is not None else None
    return coords_from_start((point or {}).get('location'))


def extract_event_start_coords(request_data, instance=None):
    """
    Read start coordinates from inbound JSON (before or after KeyMoveSerializer).

    An event linked to an avalanche area starts at the area's start point.
    Otherwise accepts either `start` or `location.start` from the client
    payload. If missing (e.g. partial update) and `instance` is provided, uses
    saved `instance.start`.
    """

    coords = avalanche_start_coords(request_data, instance)
    if coords is not None:
        return coords

    if isinstance(request_data, dict):
        start = request_data.get('start')
        if not isinstance(start, dict):
            location = request_data.get('location')
            if isinstance(location, dict):
                start = location.get('start')

        coords = coords_from_start(start)
        if coords is not None:
            return coords

    if instance:
        start_saved = getattr(instance, 'start', None)
        return coords_from_start(start_saved)

    return None


def user_may_use_point(user, coords):
    if coords is None:
        return False
    point = Point(coords[0], coords[1])
    return get_user_service_areas(user).filter(geometry__contains=point).exists()


class EventServiceAreaPermission(permissions.BasePermission):
    """
    Checks that the user has access to the area the start-point is in.
    """

    message = 'You do not have permission to create or update an event at this location.'

    def has_permission(self, request, view):
        if request.user.is_superuser:
            return True
        elif request.user.is_anonymous:
            return False

        # For detail actions (update/partial_update), defer to
        # has_object_permission so the saved instance's start location is used
        # when the request payload doesn't include one.
        if getattr(view, 'detail', False):
            return True

        return self._start_location_allowed(request.user, request.data, instance=None)

    def has_object_permission(self, request, view, obj):
        if request.user.is_superuser:
            return True

        # DBC22-8073: where the event is now, as well as where it's moved to;
        # one saved without a location goes by the new one
        saved = coords_from_start(getattr(obj, 'start', None))
        if saved is not None and not user_may_use_point(request.user, saved):
            self.message = 'You do not have permission to create or update an event at this location.'
            return False

        return self._start_location_allowed(request.user, request.data, instance=obj)

    def _start_location_allowed(self, user, request_data, instance=None):
        coords = extract_event_start_coords(request_data, instance)
        if coords is None:
            self.message = (
                'Unable to determine event start location for permission check.'
            )
            return False

        if user_may_use_point(user, coords):
            return True

        self.message = (
            'You do not have permission to create or update an event at this location.'
        )
        return False
