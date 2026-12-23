'''
Calls to other services (Keycloak, the Route Planner, the geocoder, Open511,
GBA) in the log, category external: which service, how long it took and what it
answered, so a failure names the service that failed.

The browser calls some services itself (the Route Planner when a route is
drawn, say) and reports those calls to RIDE: log_browser_call writes the same
lines for them, with source browser (apps.shared.views).

Lines have the host and path only: never the query string, headers or body,
which can hold keys and tokens.
'''

import logging
import re
import time
from urllib.parse import urlsplit

import requests
import structlog

from config.logging import scrub_text

logger = structlog.get_logger(__name__)

DEFAULT_TIMEOUT = 30  # seconds; so a hung service can't hold a worker
QUERY_STRING = re.compile(r'\?\S*')


def describe(url):
    ''' The URL for the log: scheme, host, port and path.  Not a user name and password before the host '''

    parts = urlsplit(url)
    host = parts.hostname or ''
    if ':' in host:
        host = f'[{host}]'  # an IPv6 address
    try:
        port = parts.port
    except ValueError:  # not a number
        port = None
    return f'{parts.scheme}://{host}{f":{port}" if port else ""}{parts.path}'


def status_level(status, quiet=False):
    '''
    The level for what a service answered.  5xx: the service failed, so
    alerts on errors catch it.  4xx: usually what RIDE sent, and the caller
    decides what that means
    '''

    if status is None or status < 400:
        return logging.INFO
    if quiet:
        return logging.DEBUG
    return logging.ERROR if status >= 500 else logging.WARNING


def log_browser_call(service, method, url, correlation_id, status=None, error_type=None, **details):
    '''
    Log calls the browser made, as it reported them: `count` matching calls in
    one line.  `status` is None when there was no answer, and `error_type`
    says why.  An answer below 400 can have an `error_type` too:
    UnexpectedContent, when it isn't what was asked for.

    `correlation_id` is the action the calls were for.  It's always set, None
    included: the report's own is for whatever the user did last.
    '''

    if status is None:
        # the user's connection, not the service
        level = logging.WARNING if error_type == 'Offline' else logging.ERROR
        name = 'external_request_failed'
    else:
        level = max(status_level(status), logging.WARNING if error_type else logging.INFO)
        name = 'external_request'
        details['status_code'] = status
    if error_type:
        details['error_type'] = error_type

    logger.log(level, name, category='external', source='browser', service=service, method=method, url=url,
               correlation_id=correlation_id, **details)


def call(service, method, send, url, quiet=False, **kwargs):
    '''
    Return send(url, **kwargs), e.g. requests.post, logging the call.

    `send` is passed in rather than called through requests.request so tests
    patching requests.post and the like keep working.

    `quiet` logs a call that fails (an exception, or a status of 400 and
    above) at DEBUG, for a caller retrying something that keeps failing and
    reporting that itself.  A call that succeeds is logged as usual.
    '''

    kwargs.setdefault('timeout', DEFAULT_TIMEOUT)
    details = {'category': 'external', 'service': service, 'method': method, 'url': describe(url)}
    started = time.monotonic()

    try:
        response = send(url, **kwargs)
    except Exception as error:
        # An invalid header's message quotes its value, which can be a key or
        # token, so only its class is logged
        if not isinstance(error, requests.exceptions.InvalidHeader):
            # scrubbed before it's cut: an address cut in half isn't recognised later
            details['error'] = scrub_text(QUERY_STRING.sub('', str(error)))[:500]
        logger.log(logging.DEBUG if quiet else logging.ERROR, 'external_request_failed', **details,
                   duration_ms=round((time.monotonic() - started) * 1000, 1),
                   error_type=type(error).__name__)
        raise

    status = getattr(response, 'status_code', None)
    status = status if isinstance(status, int) else None
    logger.log(status_level(status, quiet), 'external_request', **details, status_code=status,
               duration_ms=round((time.monotonic() - started) * 1000, 1))
    return response
