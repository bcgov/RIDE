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

logger = structlog.get_logger(__name__)

DEFAULT_TIMEOUT = 30  # seconds; so a hung service can't hold a worker
QUERY_STRING = re.compile(r'\?\S*')


def describe(url):
    parts = urlsplit(url)
    return f'{parts.scheme}://{parts.netloc}{parts.path}'


def call(service, method, send, url, **kwargs):
    '''
    Return send(url, **kwargs), e.g. requests.post, logging the call.

    `send` is passed in rather than called through requests.request so tests
    patching requests.post and the like keep working.
    '''

    kwargs.setdefault('timeout', DEFAULT_TIMEOUT)
    details = {'category': 'external', 'service': service, 'method': method, 'url': describe(url)}
    started = time.monotonic()

    try:
        response = send(url, **kwargs)
    except Exception as error:
        logger.error('external_request_failed', **details,
                     duration_ms=round((time.monotonic() - started) * 1000, 1),
                     error_type=type(error).__name__,
                     error=QUERY_STRING.sub('', str(error))[:500])
        raise

    status = getattr(response, 'status_code', None)
    status = status if isinstance(status, int) else None
    level = logging.WARNING if status is not None and status >= 400 else logging.INFO
    logger.log(level, 'external_request', **details, status_code=status,
               duration_ms=round((time.monotonic() - started) * 1000, 1))
    return response
