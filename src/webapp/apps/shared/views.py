'''
What the browser reports for the log: its errors (category client) and the
calls it makes to other services (category external).

Errors.  The frontend reports uncaught JavaScript errors here (frontend
app/shared/errorReporting.js), so they sit beside the backend's lines for the
same user and action.  A line has what kind of error it was, its message and
stack and the page's path, each scrubbed of email addresses and query strings
(config.logging.scrub_text) and cut to length; nothing else sent is logged.

Calls.  The browser calls some services itself, such as the Route Planner, and
reports them here (frontend app/shared/externalCalls.js), matching calls in
one group.  Each group becomes one line in the shape of the backend's own
(apps.shared.http), with source browser: they are the browser's word.
'''

import re
from datetime import datetime, timedelta, timezone
from urllib.parse import urlsplit

import structlog
from rest_framework import permissions
from rest_framework.decorators import api_view, permission_classes, throttle_classes
from rest_framework.response import Response
from rest_framework.throttling import UserRateThrottle

from config.logging import scrub_cut_address, scrub_text

from . import http
from .request_logging import SANE_ID

logger = structlog.get_logger(__name__)

KINDS = ('error', 'unhandledrejection', 'boundary')
MAX_MESSAGE = 500
MAX_STACK = 4000
MAX_PAGE = 200

# The longest an email address can be.  This much past a limit is scrubbed
# too, so an address lying across the limit is still whole when it's looked for
ADDRESS_LENGTH = 320

# Reported calls: the names in the frontend's app/shared/externalCalls.js
BROWSER_SERVICES = {'route_planner', 'geocoder', 'geobc_wfs', 'bcgnws', 'routable_locations', 'drivebc_dms',
                    'map_style', 'other'}
BROWSER_METHODS = {'GET', 'HEAD', 'POST'}
NO_ANSWER = {'NetworkError', 'Offline'}
UNEXPECTED_CONTENT = 'UnexpectedContent'  # answered, but with XML or HTML where JSON was expected
MAX_GROUPS = 20
MAX_COUNT = 100_000
MAX_MS = 24 * 60 * 60 * 1000  # a computer can sleep in the middle of a call
MAX_URL = 200
# Where a query string starts, or one that was encoded into the path
QUERY = re.compile(r'[?#]|%3F', re.IGNORECASE)


class ClientErrorThrottle(UserRateThrottle):
    '''
    The frontend sends ten a page load at most; this caps client_error lines
    at 20 a minute for each user.  A report over the limit is answered 429 and
    leaves only its request line.  Counted in the default cache, which is per
    process
    '''

    scope = 'client_errors'
    rate = '20/min'


def _text(value, limit):
    '''
    Scrubbed and then cut to length: cut first, an address across the cut
    loses its end and is logged.  Only as much as can matter is scrubbed
    '''

    if not isinstance(value, str):
        return ''
    text = scrub_text(value.strip()[:limit + ADDRESS_LENGTH])
    # the frontend cuts what it sends too (a little past these lengths), and
    # so might any other client: an address can be cut short at the very end
    return scrub_cut_address(text)[:limit]


def _path(value):
    ''' The page's path without its query string or hash, or nothing if it isn't a path '''

    if not isinstance(value, str):
        return ''
    path = value.strip().split('?')[0].split('#')[0]
    return _text(path, MAX_PAGE) if path.startswith('/') else ''


@api_view(http_method_names=['POST'])
@permission_classes([permissions.IsAuthenticated])  # in an organization or not
@throttle_classes([ClientErrorThrottle])
def report_client_error(request):
    data = request.data if isinstance(request.data, dict) else {}

    kind = data.get('kind')
    message = _text(data.get('message'), MAX_MESSAGE)
    if kind not in KINDS:
        return Response(status=400, data={ 'detail': 'Unsupported kind' })
    if not message:
        return Response(status=400, data={ 'detail': 'A message is required' })

    logger.warning('client_error', category='client', kind=kind, error=message,
                   stack=_text(data.get('stack'), MAX_STACK) or None,
                   page=_path(data.get('page')) or None)
    return Response(status=204)


class ExternalCallsThrottle(UserRateThrottle):
    '''
    A tab making calls sends a report every ten seconds, and another when it's
    hidden or closed.  With MAX_GROUPS this caps a user's external_request
    lines at 600 a minute, in each process
    '''

    scope = 'external_calls'
    rate = '30/min'


def _number(value, low, high, kinds=(int, float)):
    ''' `value` if it's a number from `low` to `high`, otherwise None '''

    if isinstance(value, bool) or not isinstance(value, kinds) or not low <= value <= high:
        return None
    return value


def _known(value, names):
    return value if isinstance(value, str) and value in names else None


def _service_url(value):
    ''' The host and path of a URL that was called, or None if it isn't one '''

    if not isinstance(value, str):
        return None
    text = QUERY.split(value[:MAX_URL + ADDRESS_LENGTH], maxsplit=1)[0]
    try:
        parts = urlsplit(text)
        if parts.scheme not in ('http', 'https') or not parts.hostname:
            return None
        url = http.describe(text)
    except ValueError:  # e.g. half an IPv6 address
        return None
    return scrub_text(url.replace('%40', '@'))[:MAX_URL]


def _read_group(group, now):
    ''' The arguments for http.log_browser_call from one reported group, or None if any of it is wrong '''

    if not isinstance(group, dict):
        return None

    status = _number(group.get('status'), 100, 599, int)
    error_type = _known(group.get('error'), NO_ANSWER | {UNEXPECTED_CONTENT})
    if (status is None and group.get('status') is not None) or (error_type is None and group.get('error') is not None):
        return None
    # answered or not, never both or neither
    if (status is None) != (error_type in NO_ANSWER):
        return None
    if error_type == UNEXPECTED_CONTENT and status >= 400:
        return None

    age = _number(group.get('age_ms'), 0, MAX_MS)
    call = {
        'service': _known(group.get('service'), BROWSER_SERVICES),
        'method': _known(group.get('method'), BROWSER_METHODS),
        'url': _service_url(group.get('url')),
        'count': _number(group.get('count'), 1, MAX_COUNT, int),
        'duration_ms': _number(group.get('duration_ms'), 0, MAX_MS),
        'max_duration_ms': _number(group.get('max_duration_ms'), 0, MAX_MS),
    }
    if age is None or None in call.values():
        return None

    # from the call's age, not the time on the user's clock
    called_at = (now - timedelta(milliseconds=age)).isoformat(timespec='milliseconds').replace('+00:00', 'Z')
    action = group.get('correlation_id')
    return {
        **call,
        'called_at': called_at,
        'status': status,
        'error_type': error_type,
        'correlation_id': action if isinstance(action, str) and SANE_ID.fullmatch(action) else None,
    }


@api_view(http_method_names=['POST'])
@permission_classes([permissions.IsAuthenticated])  # in an organization or not
@throttle_classes([ExternalCallsThrottle])
def report_external_calls(request):
    data = request.data if isinstance(request.data, dict) else {}
    groups = data.get('calls')
    if not isinstance(groups, list):
        return Response(status=400, data={ 'detail': 'A list of calls is required' })

    now = datetime.now(timezone.utc)
    calls = [call for call in (_read_group(group, now) for group in groups[:MAX_GROUPS]) if call]
    if not calls:
        return Response(status=400, data={ 'detail': 'No call could be read' })

    for call in calls:
        http.log_browser_call(**call)

    # calls the browser had no room for, and groups that couldn't be read
    dropped = _number(data.get('dropped'), 0, MAX_COUNT, int) or 0
    invalid = len(groups) - len(calls)
    if dropped or invalid:
        logger.warning('external_calls_omitted', category='external', source='browser',
                       dropped=dropped, invalid=invalid)
    return Response(status=204)
