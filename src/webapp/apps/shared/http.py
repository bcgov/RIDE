'''
Calls to other services (Keycloak, the Route Planner, the geocoder, Open511)
in the log, category external: which service, how long it took and what it
answered, so a failure names the service that failed.

Lines have the host and path only: never the query string, headers or body,
which can hold keys and tokens.
'''

import logging
import re
import time
from urllib.parse import urlsplit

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
        # scrubbed before it's cut: an address cut in half isn't recognised later
        logger.log(logging.DEBUG if quiet else logging.ERROR, 'external_request_failed', **details,
                   duration_ms=round((time.monotonic() - started) * 1000, 1),
                   error_type=type(error).__name__,
                   error=scrub_text(QUERY_STRING.sub('', str(error)))[:500])
        raise

    status = getattr(response, 'status_code', None)
    status = status if isinstance(status, int) else None
    # 5xx: the service failed, so alerts on errors catch it.  4xx: usually
    # what RIDE sent, and the caller decides what that means
    if status is None or status < 400:
        level = logging.INFO
    elif quiet:
        level = logging.DEBUG
    elif status >= 500:
        level = logging.ERROR
    else:
        level = logging.WARNING
    logger.log(level, 'external_request', **details, status_code=status,
               duration_ms=round((time.monotonic() - started) * 1000, 1))
    return response
