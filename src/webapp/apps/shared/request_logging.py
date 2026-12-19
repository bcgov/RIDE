'''
Additions to django-structlog's request logging (see config/logging.py).

RequestMiddleware binds request_id, user_id and ip for every line logged while
a request runs, and logs request_finished (or request_failed, with the
traceback).  These receivers add:

- `correlation_id`: the browser's id for one user action, which can span
  several requests (frontend app/shared/correlation.js)
- `source`: admin for Django admin, otherwise api
- `session_id` (a hash, never the key itself) and `user_guid`
- on request_finished: method, path and route (never the query string),
  duration_ms and user_agent
- on Django admin actions: the action's name and how many rows it ran on
'''

import hashlib
import re
import time

import structlog
from django.dispatch import receiver
from django_structlog import signals

CORRELATION_ID = re.compile(r'[A-Za-z0-9-]{8,64}')
USER_GUID_SESSION_KEY = 'log_user_guid'  # set at sign in, see apps.users.signals

# Prometheus scrapes these every few seconds; logging them would drown the rest
SKIPPED_PATHS = {'/metrics'}


def hash_session_key(session_key):
    return hashlib.sha256(session_key.encode()).hexdigest()[:16] if session_key else None


def get_source(request):
    return 'admin' if request.path.startswith('/admin/') else 'api'


def _read_session(request, key):
    ''' Read the session without marking it accessed (which would add Vary: Cookie) '''

    session = getattr(request, 'session', None)
    if session is None:
        return None

    accessed = session.accessed
    value = session.get(key)
    session.accessed = accessed
    return value


def _format_request(request):
    return f'{request.method} {request.path}'


@receiver(signals.bind_extra_request_metadata)
def bind_request_metadata(request, logger, log_kwargs, **kwargs):
    request._log_started = time.monotonic()

    context = {'source': get_source(request)}

    if request.path in SKIPPED_PATHS:
        context['log_skip'] = True

    correlation_id = request.headers.get('x-correlation-id', '')
    if CORRELATION_ID.fullmatch(correlation_id):
        context['correlation_id'] = correlation_id

    session = getattr(request, 'session', None)
    if session is not None and session.session_key:
        context['session_id'] = hash_session_key(session.session_key)
        user_guid = _read_session(request, USER_GUID_SESSION_KEY)
        if user_guid:
            context['user_guid'] = user_guid

    # Django admin actions (delete selected, rebuild polygons...) post to the
    # changelist; name them on every line of the request
    if context['source'] == 'admin' and request.method == 'POST' and 'action' in request.POST:
        context['admin_action'] = request.POST.get('action')
        context['admin_action_selected'] = len(request.POST.getlist('_selected_action'))

    structlog.contextvars.bind_contextvars(**context)
    log_kwargs['category'] = 'request'
    log_kwargs['request'] = _format_request(request)  # without the query string


def _finished_metadata(request, log_kwargs):
    log_kwargs['category'] = 'request'
    log_kwargs['request'] = _format_request(request)
    log_kwargs['method'] = request.method
    log_kwargs['path'] = request.path

    match = getattr(request, 'resolver_match', None)
    if match is not None:
        log_kwargs['route'] = match.route

    started = getattr(request, '_log_started', None)
    if started is not None:
        log_kwargs['duration_ms'] = round((time.monotonic() - started) * 1000, 1)

    log_kwargs['user_agent'] = request.headers.get('user-agent')


@receiver(signals.bind_extra_request_finished_metadata)
def bind_request_finished_metadata(request, logger, response, log_kwargs, **kwargs):
    _finished_metadata(request, log_kwargs)


@receiver(signals.bind_extra_request_failed_metadata)
def bind_request_failed_metadata(request, logger, exception, log_kwargs, **kwargs):
    _finished_metadata(request, log_kwargs)
