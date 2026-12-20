import datetime
import logging
import os
from zoneinfo import ZoneInfo

from allauth.socialaccount.models import SocialAccount
from django.conf import settings
import requests
import structlog
from config.adapter import get_oidc_claims
from config.logging import scrub_text
from prometheus_client import Counter
from rest_framework.exceptions import ValidationError

from apps.events.enums import EVENT_SUBTYPE_GROUPS, NULL_SUBTYPE_SITUATIONS, Severity, Status, EventType, SITUATION_LOOKUP, EventSubtype
from apps.events.roads import roads
from apps.shared import http, log_context, tz_finder

logger = structlog.get_logger(__name__)
OPEN511_SYNC_FAILURES = Counter(
    "ride_open511_sync_failures",
    "Number of failed attempts to synchronize events with Open511.",
)
OPEN511_SYNC_SUCCESSES = Counter(
    "ride_open511_sync_successes",
    "Number of successful synchronizations with Open511.",
)

accepted_roads = {road["NAME"]: road["ID"] for road in roads}

# A queued row is retried every minute until Open511 takes it.  Its first
# failures are warnings; one that reaches SYNC_ESCALATE attempts isn't going
# away by itself, so that attempt is an error, as is every SYNC_REPEAT-th
# after it (hourly).  The attempts in between are logged at DEBUG, unless
# someone ran the sync by hand.
SYNC_ESCALATE = 5
SYNC_REPEAT = 60


class Open511Rejected(ValidationError):
    '''
    Open511 answered without accepting the event.  detail['open511'] holds the
    response body; `errors` is the list of validation errors, when it gave one
    '''

    def __init__(self, response, errors=None):
        super().__init__({'open511': [response.text]})
        self.response_status = response.status_code
        self.response_body = str(response.text)
        self.errors = errors


DEFAULT_ZONEINFO = ZoneInfo("America/Vancouver")


def sentence(text):
    text = (text or "").strip()
    if not text:
        return ""
    return text if text.endswith(".") else f"{text}."


def words_join(items):
    items = [i for i in items if i]
    if not items:
        return ""
    if len(items) == 1:
        return items[0]
    if len(items) == 2:
        return f"{items[0]} and {items[1]}"
    return f"{', '.join(items[:-1])}, and {items[-1]}"


def format_long_date(value, zone_info=DEFAULT_ZONEINFO):
    if not value:
        return None
    local = value.astimezone(zone_info) if value.tzinfo else value
    day = local.day
    if 11 <= day <= 13:
        suffix = "th"
    else:
        suffix = {1: "st", 2: "nd", 3: "rd"}.get(day % 10, "th")
    time_str = local.strftime("%I:%M%p").lstrip("0").lower()
    return f"{local.strftime('%B')} {day}{suffix}, {local.year} at {time_str} {local.strftime("%Z")}"


def get_impact_label(impact):
    label = impact.get("label")
    if label:
        return label
    impact_id = impact.get("id")
    if not impact_id:
        return None
    from apps.events.models import TrafficImpact
    match = TrafficImpact.objects.filter(id=impact_id).first()
    return match.label if match else None


def get_schedule_description(schedule, start_time):
    '''
    Return a one line description for the schedule, or None.

    Parse the schedule object and return a one line description that includes
    the time of day and the days of the week.  Where possible, condense text
    as in common usage (e.g., "Monday to Thursday" instead of listing each day,
    or "weekends" instead of "Saturday, Sunday").

    `start_time` must be a timezone aware datetime that should be geographically
    correct with respect to the start point of the event (e.g., an event in
    Cranbrook shows as being in either MST or MDT, rather than PDT)

    If the end time is earlier than the start time, present the times as
    starting on one day and ending on the next.

    Examples:
        All day, every day
        From 9:00 AM to 6:00 PM MDT, weekdays
        From 6:00 PM to 6:00 AM MDT the next day, Thursday to Saturday
        All day, Tuesday to Thursday and weekends
    '''

    # find sequential groups of days in the week
    group = []
    groups = [group]

    for day in ORDERED_DAYS:
        if schedule.get(day):
            group.append(DAY_LABELS[day])
        else:
            group = []
            groups.append(group)

    groups = [group for group in groups if len(group) > 0]

    if len(groups) == 0:  # no days selected
        return None

    # convert groups to phrases
    grouped = []
    for group in groups:
        if len(group) == 7:
            grouped.append('every day')
        elif len(group) > 2:
            last_day = group.pop()
            if group[0] == 'Monday' and last_day == 'Friday':
                grouped.append('weekdays')
            else:
                grouped.append(f'{group[0]} to {last_day}')
        elif group == ['Saturday', 'Sunday']:
            grouped.append('weekends')
        else:
            grouped = grouped + group

    day_text = words_join(grouped)

    if schedule.get("allDay"):
        return sentence(f"All day, {day_text}")

    starts_dt = starts = ends = next_day = ''
    timezone = start_time.strftime('%Z')

    if schedule.get("startTime"):
        starts_dt = datetime.datetime.strptime(schedule.get("startTime"), '%H:%M')
        starts_dt = starts_dt.replace(year=start_time.year,
                                month=start_time.month,
                                day=start_time.day,
                                tzinfo=start_time.tzinfo)
        starts = starts_dt.strftime("%I:%M %p").lstrip("0")

    if schedule.get("endTime"):
        ends = datetime.datetime.strptime(schedule.get("endTime"), '%H:%M')
        ends = ends.replace(year=start_time.year,
                            month=start_time.month,
                            day=start_time.day,
                            tzinfo=start_time.tzinfo)
        if starts_dt and ends <= starts_dt:
            next_day = ' the next day'
        ends = ends.strftime("%I:%M %p").lstrip("0")

    text = None
    if starts and ends:
        text = sentence(f"From {starts} to {ends} {timezone}{next_day}, {day_text}")
    elif starts:
        text = sentence(f"From {starts} {timezone}, {day_text}")
    elif ends:
        text = sentence(f"Until {ends} {timezone}, {day_text}")

    return text


def get_location_description(event):
    res = ''

    has_start_location = event.start and event.start.get('name')
    has_end_location = event.end and event.end.get('name')

    start_point_name = ''
    if has_start_location:  # Defensive, start point is mandatory
        start_point_name = event.start.get('name')

        # Start descriptions
        res = ' from ' if has_end_location else ' at '
        res += start_point_name

        # Add phrase from first start ref location
        start_ref_locations = event.start.get('nearby', [])  # target_event.start is mandatory
        has_start_ref_locs = start_ref_locations and len(start_ref_locations) > 0

        if has_start_ref_locs:
            for start_i, start_loc in enumerate(start_ref_locations):
                # Add 'and' if last location of many
                last_start_loc = start_i == len(start_ref_locations) - 1 and len(start_ref_locations) > 1
                res += ' and ' if last_start_loc else ', '
                res += start_loc['phrase']

    # End descriptions
    if has_end_location:  # end point is optional
        end_point_name = event.end.get('name')

        # end point is on a different road
        has_different_name = start_point_name != end_point_name

        # has at least one reference location
        end_ref_locations = event.end.get('nearby', [])
        has_ref_locs = end_ref_locations and len(end_ref_locations) > 0

        # Append to res if either or both is true
        if has_different_name or has_ref_locs:
            res += ' to '

            if has_different_name:
                res += end_point_name + ', '

            if has_ref_locs:
                for end_i, end_loc in enumerate(end_ref_locations):
                    # Add 'and' if last location of many
                    last_end_loc = end_i == len(end_ref_locations) - 1 and len(end_ref_locations) > 1
                    if last_end_loc:
                        res += ' and '

                    # comma if not first ref location
                    elif end_i != 0:
                        res += ', '

                    res += end_loc['phrase']

    return res

DAY_LABELS = {
    "mon": "Monday",
    "tue": "Tuesday",
    "wed": "Wednesday",
    "thu": "Thursday",
    "fri": "Friday",
    "sat": "Saturday",
    "sun": "Sunday",
}
ORDERED_DAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"]

VANCOUVER = [-123.116226, 49.246292]

LONG_FORMAT = '%-I:%M %p %Z on %A %B %-d, %Y'
if os.name == 'nt':
    LONG_FORMAT = '%#I:%M %p %Z on %A %B %#d, %Y'

def build_event_description(event, ivr=False):

    parts = []

    start_location = event.start or None
    timezone = ZoneInfo('America/Vancouver')
    if start_location is not None:
        coords = start_location.get('coords') or VANCOUVER
        zone = tz_finder.timezone_at(lng=coords[0], lat=coords[1]) or 'America/Vancouver'
        timezone = ZoneInfo(zone)

    # Situation
    if event.situation and event.situation in SITUATION_LOOKUP:
        # Non-rc location for IVR
        sitn_loc_description = get_location_description(event) if ivr else ''
        parts.append(sentence(SITUATION_LOOKUP[event.situation].label + sitn_loc_description))

    # Rcs and chainups
    if event.event_type == EventType.ROAD_CONDITION or event.event_type == EventType.CHAIN_UP:
        conditions_prefix = ''

        # Conditions for rcs
        if event.event_type == EventType.ROAD_CONDITION:
            for index, condition in enumerate(event.conditions):
                if index > 0:
                    if index == len(event.conditions) - 1:
                        conditions_prefix += " and "

                    else:
                        conditions_prefix += ", "

                conditions_prefix += f"{condition['label']}"

        # Static text for chainups
        else:
            conditions_prefix = 'Commercial chain up in effect on '

        # Location for IVR
        loc_description = ''
        if ivr:
            # Bulk rcs
            if event.segment:
                loc_description = event.segment.description.split(',')[1]

            # Non-segment rcs
            elif event.chainup:
                loc_description = event.chainup.name

            else:
                loc_description = get_location_description(event)

        parts.append(sentence(conditions_prefix + loc_description))

    # Schedule
    local_start_time = datetime.datetime.now(timezone)
    if event.start_time or event.end_time:

        start = end = None
        if event.start_time:
            local_start_time = event.start_time.astimezone(timezone)
            start = local_start_time.strftime(LONG_FORMAT)

        if event.end_time:
            local_end_time = event.end_time.astimezone(timezone)
            end = local_end_time.strftime(LONG_FORMAT)

        if start and end:
            parts.append(sentence(f"Starting {start} until {end}"))
        elif start:
            parts.append(sentence(f"Starting {start}"))
        elif end:
            parts.append(sentence(f"Until {end}"))

    for schedule in event.schedules or []:
        parts.append(get_schedule_description(schedule, local_start_time))

    # Estimated delay amount/unit
    if event.delay_amount:
        unit = event.delay_unit or "minutes"
        parts.append(sentence(f"Expect {event.delay_amount} {unit} delay"))

    # Impacts
    for impact in event.impacts or []:
        label = get_impact_label(impact)
        if label:
            parts.append(sentence(label))

    # Restrictions
    for restriction in event.restrictions or []:
        label = restriction.get("label")
        text = restriction.get("text")
        if label and text:
            parts.append(sentence(f"{label} restriction: {text}"))
        elif label:
            parts.append(sentence(label))
        elif text:
            parts.append(sentence(text))

    if ivr:
        # Last update for ivr
        last_update = event.last_updated or datetime.datetime.now(timezone)
        if last_update:
            parts.append(sentence(f"Last update: {format_long_date(last_update, timezone)}"))

        # Next update for ivr
        next_update = event.next_update
        if next_update:
            parts.append(sentence(f"Next update: {format_long_date(next_update, timezone)}"))

    # Additional
    if event.additional:
        parts.append(sentence(event.additional))

    # External url, not to be added to ivr. To be removed in rework
    if event.link and not ivr:
        parts.append(sentence(f"More info: {event.link}"))

    return " ".join([part for part in parts if part])

def get_username(target_event):
    prefix = getattr(settings, 'EVENT_PREFIX', 'RIDE') + '_'
    suffix = f"{target_event.user.first_name} {target_event.user.last_name}".strip()

    social_account = SocialAccount.objects.filter(user=target_event.user).first()
    if social_account:
        claims = get_oidc_claims(social_account)
        username = claims.get('bceid_username') or claims.get('idir_username')
        if username:
            suffix = username

    return prefix + suffix


def format_open511_datetime(value):
    """Format a datetime for Open511 JSON (America/Vancouver, ISO-8601 with seconds)."""
    if value is None:
        return None
    local = value.astimezone(DEFAULT_ZONEINFO)
    return local.replace(tzinfo=None).isoformat(timespec="seconds")


def build_open511_schedule(target_event):
    # Start time is mandatory, fallback to created time if missing
    start_time_str = target_event.start_time if target_event.start_time else target_event.created
    start = format_open511_datetime(start_time_str)
    interval = f"{start}/"

    # End time is optional
    end = format_open511_datetime(target_event.end_time) if target_event.end_time else ''
    interval += f"{end}"

    return {"intervals": [interval]}


def build_event_payload(target_event):
    def normalize_direction(direction):
        mapping = {
            "Eastbound": "E",
            "Westbound": "W",
            "Northbound": "N",
            "Southbound": "S",
            "Both directions": "BOTH",
            "Both": "BOTH",
            "E": "E",
            "W": "W",
            "N": "N",
            "S": "S",
            "BOTH": "BOTH",
        }
        return mapping.get(direction, "BOTH")

    def normalize_status(status):
        if status == "Inactive" or status == Status.INACTIVE:
            return Status.OPEN511_ARCHIVED
        return Status.ACTIVE

    def get_severity(severity_label):
        severity_map = {severity.label: severity.value for severity in Severity}
        return severity_map.get(severity_label, Severity.MINOR.value)

    def get_event_type(event_type):
        event_type_map = {
            'Planned event': EventType.CONSTRUCTION.value,
            'Incident': EventType.INCIDENT.value,
            'ROAD_CONDITION': EventType.ROAD_CONDITION.value,
        }

        if event_type in event_type_map:
            return event_type_map[event_type]

        return EventType.INCIDENT.value

    def get_primary_geometry():
        if target_event.geometry is None:
            return None

        if target_event.geometry.geom_type == "GeometryCollection":
            # Start point(0), end point(1), linestring(2) - return linestring
            if len(target_event.geometry) > 1:
                return target_event.geometry[2]

            return target_event.geometry[0]

        return target_event.geometry

    def get_coordinates(geometry):
        if geometry is None:
            start_coords = (target_event.start or {}).get("coords")
            return start_coords or []
        if geometry.geom_type == "Point":
            return list(geometry.coords)
        return [list(pair) for pair in geometry.coords]

    def get_state():
        from apps.events.models import TrafficImpact

        impact_ids = [impact.get("id") for impact in (target_event.impacts or []) if impact.get("id")]
        if not impact_ids:
            return "ALL_LANES_OPEN"

        is_closed = TrafficImpact.objects.filter(id__in=impact_ids, closed=True).exists()
        return "CLOSED" if is_closed else "ALL_LANES_OPEN"

    def get_headline():
        return target_event.event_type

    def get_event_subtypes():
        event_sitr = target_event.situation or ""
        if event_sitr in NULL_SUBTYPE_SITUATIONS:
            return []

        matched_subtypes = []
        for subtype, subtype_sitrs in EVENT_SUBTYPE_GROUPS.items():
            if event_sitr in subtype_sitrs:
                matched_subtypes.append(subtype)
                break

        # Append planned event subtype for all planned events
        if target_event.event_type == "Planned event" and EventSubtype.PLANNED_EVENT not in matched_subtypes:
            matched_subtypes.append(EventSubtype.PLANNED_EVENT)

        # Default to HAZARD if nothing matched, must use .value for capitalized text
        return [s.value for s in matched_subtypes] or [EventSubtype.HAZARD.value]

    def get_default_road_name():
        road_name = "Other Roads"

        # DBC22-6236: Use segment name for bulk road conditions
        if target_event.event_type == EventType.ROAD_CONDITION and target_event.segment:
            road_name = target_event.segment.route.name

        return road_name

    def build_road():
        road_name_keys = (
            "name",
            "ROAD_NAME_FULL",
            "ROAD_NAME_ALIAS1",
            "ROAD_NAME_ALIAS2",
            "ROAD_NAME_ALIAS3",
            "ROAD_NAME_ALIAS4",
        )
        corrected_name = get_default_road_name()
        for key in road_name_keys:
            name = (target_event.start or {}).get(key)
            candidate = name.replace("Hwy", "Highway") if name else ""
            if candidate in accepted_roads:
                corrected_name = candidate
                break

        road = {
            "name": corrected_name,
            "direction": normalize_direction(target_event.direction),
            "state": get_state(),
        }

        if (target_event.start or {}).get("ROAD_NAME_FULL"):
            road["from"] = target_event.start.get("ROAD_NAME_FULL")

        else:
            road["from"] = get_default_road_name()

        if target_event.delay_amount:
            road["+delay"] = f"{target_event.delay_amount} {target_event.delay_unit}"

        if target_event.additional:
            road["+detour"] = target_event.additional

        return road

    def get_last_publish_userid():
        from apps.events.models import Event

        first_approved = Event.objects.filter(
            approved=True,
            id=target_event.id
        ).order_by("version").first()

        return get_username(first_approved or target_event)

    def get_areas():
        areas = []
        if target_event.service_area:
            sa = target_event.service_area
            areas.append({"name": (sa.parent.name if sa.parent else sa.name) + ' ' + 'District'})

        return areas

    geometry = get_primary_geometry()
    payload_event = {
        "jurisdiction": "drivebc.ca",
        "id": target_event.id,
        "headline": get_headline(),
        "status": normalize_status(target_event.status).value,
        "created": format_open511_datetime(target_event.created),
        "updated": format_open511_datetime(target_event.last_updated),
        "timezone": "America/Vancouver",
        "description": build_event_description(target_event, ivr=True),
        "+ivr_message": build_event_description(target_event, ivr=True),
        "+linear_reference_km": 0,
        "schedule": build_open511_schedule(target_event),
        "event_type": get_event_type(target_event.event_type),
        "event_subtypes": get_event_subtypes(),
        "severity": get_severity(target_event.severity),
        "last_update_userid": get_username(target_event),
        "last_publish_userid": get_last_publish_userid(),
        "geography": {
            "type": geometry.geom_type if geometry else "Point",
            "coordinates": get_coordinates(geometry),
        },
        "roads": [build_road()],
        "areas": get_areas(),
    }

    if geometry is not None:
        centroid = geometry.centroid
        payload_event["midpoint_longitude"] = centroid.x
        payload_event["midpoint_latitude"] = centroid.y

    if target_event.service_area_id:
        payload_event["service_area_number"] = target_event.service_area_id

    return payload_event


def generate_open511_payload(event, previous_approved=None):
    # Event removed or updated, generate difference from last approved version
    if previous_approved:
        current_payload = build_event_payload(event)
        previous_payload = build_event_payload(previous_approved)
        patch_event = {"id": event.id}

        compare_keys = (
            set(current_payload.keys()) | set(previous_payload.keys())
        ) - {"id", "created"}

        for key in compare_keys:
            previous_value = previous_payload.get(key)
            current_value = current_payload.get(key)
            if previous_value != current_value:
                patch_event[key] = current_value

        # Updated value found, fill user ids and patch
        if len(patch_event) > 1:
            patch_event['last_update_userid'] = current_payload.get('last_update_userid')
            patch_event['last_publish_userid'] = current_payload.get('last_publish_userid')
            return {"events": [patch_event]}

    # Event created, generate entire payload
    return {"events": [build_event_payload(event)]}


def _open511_config():
    api_url = getattr(settings, "OPEN511_API_URL", "")
    api_key = getattr(settings, "OPEN511_API_KEY", "")
    if not api_url or not api_key:
        logger.warning('open511_not_configured')
        return None, None

    return api_url, api_key


def queue_open511_data_sync(event):
    from apps.events.models import Event, Open511SyncQueue

    api_url, _ = _open511_config()
    if not api_url:
        return None

    # Do not sync unapproved events
    if not event.approved:
        return None

    # Existing queued row found for event ID, update and return
    item = Open511SyncQueue.objects.select_for_update().filter(event_key=event.id).first()
    if item:
        item.event = event
        item.attempts = 0
        item.log_context = log_context.snapshot()
        item.save(update_fields=['event', 'attempts', 'log_context'])
        return

    # Create new row otherwise
    previous = Event.objects.filter(id=event.id, approved=True, version__lt=event.version)\
        .order_by("-version").first()  # POST if previous is None, PATCH otherwise
    Open511SyncQueue.objects.create(event_key=event.id, event=event, previous=previous,
                                    log_context=log_context.snapshot())


def process_open511_queue(manual=False):
    '''
    Send the latest queued version of each event to Open511, oldest row first.
    `manual` is for a run someone asked for, e.g. from the admin: its failures
    are never logged below WARNING.
    '''
    from apps.events.models import Open511SyncQueue

    synced = failed = skipped = 0
    for item in Open511SyncQueue.objects.select_related('event', 'previous').order_by('created', 'pk'):
        # lines for the row carry the ids of the request that queued it
        with log_context.restored(item.log_context, event_id=item.event.id, version=item.event.version):
            level = get_sync_failure_level(item.attempts + 1)
            if manual:
                # whoever ran it is looking for why the row is stuck
                level = max(level, logging.WARNING)
            try:
                sent = send_open511_data(item.event, item.previous, quiet=level == logging.DEBUG)

            # Failed row, increase attempt and stay in queue for next task
            except Exception as e:
                item.attempts += 1
                item.save(update_fields=['attempts'])
                logger.log(level, 'open511_sync_failed', attempt=item.attempts, **describe_sync_failure(e))
                failed += 1
                continue

            if sent:
                logger.info('open511_synced', method='PATCH' if item.previous else 'POST')
                synced += 1
            else:
                # the settings were taken away after the row was queued:
                # nothing went to Open511, and the row is dropped as before
                logger.warning('open511_sync_skipped', reason='not_configured')
                skipped += 1

        # Remove the row: synced, or with nowhere to send it
        Open511SyncQueue.objects.filter(event=item.event).delete()

        # A newer version may have been queued while this was running
        # update previous to prevent running wrong post/patch in next sync
        Open511SyncQueue.objects.filter(pk=item.pk).update(previous=item.event)

    return {'synced': synced, 'failed': failed, 'skipped': skipped}


def get_sync_failure_level(attempt):
    ''' The level a row's failed attempt is logged at '''

    if attempt < SYNC_ESCALATE:
        return logging.WARNING
    if (attempt - SYNC_ESCALATE) % SYNC_REPEAT == 0:
        return logging.ERROR
    return logging.DEBUG


def describe_sync_failure(error):
    ''' Why a sync failed, for its one line in the log '''

    if isinstance(error, Open511Rejected):
        details = {'reason': 'validation' if error.errors else 'rejected', 'status_code': error.response_status}
        if error.errors:
            details['errors'] = error.errors
        else:
            details['response_body'] = scrub_text(error.response_body)[:500]
        return details

    # The call itself failed (external_request_failed has the rest), or the
    # payload couldn't be built, which needs the traceback to find
    details = {'reason': type(error).__name__, 'error': scrub_text(str(error))[:500]}
    if not isinstance(error, requests.RequestException):
        details['exc_info'] = error
    return details


def get_validation_errors(data):
    '''
    The validation errors in Open511's answer (those of the first event), or
    None.  They can quote what RIDE sent, and the formatter's scrub doesn't
    look inside lists, so each is scrubbed here, before it's cut.
    '''

    try:
        errors = list(data['event_validation_errors'].values())[0]
    except Exception:
        return None

    errors = errors if isinstance(errors, list) else [errors]
    return [scrub_text(str(error))[:500] for error in errors[:20]] or None


def send_open511_data(event, previous_approved=None, quiet=False):
    '''
    POST/PATCH to Open511 endpoint.  Returns whether the event was sent:
    False when Open511 isn't configured, and nothing was.

    Raises Open511Rejected when Open511 answers without accepting the event,
    or whatever the call raised.  `quiet` logs a failed call at DEBUG, for a
    row that keeps failing.
    '''

    api_url, api_key = _open511_config()
    if not api_url:
        return False

    payload = generate_open511_payload(event, previous_approved)
    if payload is None:
        return False

    headers = {
        "Content-Type": "application/json",
        "X-API-KEY": api_key,
    }

    method = 'PATCH' if previous_approved else 'POST'
    request_method = requests.patch if previous_approved else requests.post

    try:
        response = http.call('open511', method, request_method, api_url, quiet=quiet,
                             json=payload, headers=headers, timeout=30)

        if response.status_code == 200:
            try:
                data = response.json()
            except ValueError:
                # not JSON, e.g. a proxy's maintenance page: the body says more
                # than the decoder's error
                raise Open511Rejected(response) from None

            if isinstance(data, dict) and data.get('success'):
                OPEN511_SYNC_SUCCESSES.inc()
                return True

            # Raise so process_open511_queue counts a failed attempt and retries the row next run
            raise Open511Rejected(response, get_validation_errors(data))

        raise Open511Rejected(response)
    except Exception:
        OPEN511_SYNC_FAILURES.inc()
        raise

