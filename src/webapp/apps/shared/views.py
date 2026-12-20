'''
Errors from the browser in the log (category client).

The frontend reports uncaught JavaScript errors here (frontend
app/shared/errorReporting.js), so they sit beside the backend's lines for the
same user and action.  A line has what kind of error it was, its message and
stack and the page's path, each scrubbed of email addresses and query strings
(config.logging.scrub_text) and cut to length; nothing else sent is logged.
'''

import re

import structlog
from rest_framework import permissions
from rest_framework.decorators import api_view, permission_classes, throttle_classes
from rest_framework.response import Response
from rest_framework.throttling import UserRateThrottle

from config.logging import REDACTED, scrub_text

logger = structlog.get_logger(__name__)

KINDS = ('error', 'unhandledrejection', 'boundary')
MAX_MESSAGE = 500
MAX_STACK = 4000
MAX_PAGE = 200

# The longest an email address can be.  This much past a limit is scrubbed
# too, so an address lying across the limit is still whole when it's looked for
ADDRESS_LENGTH = 320
# The start of an address at the very end of the text.  The frontend cuts what
# it sends too (a little past these lengths), and so might any other client
CUT_ADDRESS = re.compile(r'(?<![\w.+-])[\w.+-]+@[\w.-]*\Z')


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
    return CUT_ADDRESS.sub(REDACTED, text)[:limit]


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
