'''
Additions to django-structlog's request logging (see config/logging.py).

Its RequestMiddleware (ours is apps.shared.middleware.RequestLogMiddleware)
binds request_id, user_id and ip for every line logged while a request runs,
and logs request_finished (or request_failed, with the traceback).  These
receivers add:

- `correlation_id`: the browser's id for one user action, which can span
  several requests (frontend app/shared/correlation.js)
- `source`: admin for Django admin, otherwise api
- `session_id` (a hash, never the key itself) and `user_guid`
- method and path (never the query string), and on request_finished the
  route and duration_ms.  django-structlog's `request` field, which repeats
  the method and path, is dropped.  So is the user agent: nginx's access line
  for the same request_id has it, and the sign in lines carry it
- on Django admin actions: the action's name and how many rows it ran on
- why Django REST Framework refused a request: `reason` (and `reason_code`)
  for a sentence or code written by RIDE or DRF, or `invalid_fields`, each
  failed field with DRF's error codes.  Never the field's message, which can
  repeat what was sent, nor the part of DRF's own sentences that does (a
  header or a piece of the body)
- `background` on requests the frontend made by itself (polling)

The request line keeps the user the request started with when they're gone by
the end: signing out, or DRF dropping the user when it can't parse the body or
the CSRF check fails.
'''

import hashlib
import re
import time

import structlog
from django.dispatch import receiver
from django_structlog import signals
from rest_framework.response import Response

from config.logging import scrub_text

# An id from nginx or the browser is only used when it looks like one
SANE_ID = re.compile(r'[A-Za-z0-9-]{8,64}')
USER_GUID_SESSION_KEY = 'log_user_guid'  # set at sign in, see apps.users.signals

# Prometheus scrapes these every few seconds; logging them would drown the rest
SKIPPED_PATHS = {'/metrics'}

# The requests the frontend repeats by itself (the map's poll for events).
# Only these are quietened when they say they're background requests
BACKGROUND_PATHS = {'/api/events/internal'}

# Reports the frontend sends only to have lines written (apps.shared.views).
# The lines say everything the request did
REPORT_PATHS = {'/api/external-calls'}

REASON_LENGTH = 200
MAX_INVALID_FIELDS = 20

# Where DRF's own sentences start repeating the request: "JSON parse error - "
# (a bad byte of the body), "Multipart form parse error - " (the Content-Type),
# "CSRF Failed: Referer checking failed - " (the Referer) and
# 'Unsupported charset "' (the Content-Type's)
QUOTED_PART = re.compile(r' - | "')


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


def get_user_agent(request):
    ''' The browser's user agent, for sign in lines (cut short: it's client supplied) '''

    agent = request.headers.get('user-agent') if request is not None else None
    return agent[:512] if agent else None


def is_background(request):
    ''' Sent by the frontend on its own, not for something the user did (X-Background: 1) '''

    return request.headers.get('x-background') == '1'


def signed_out(request):
    ''' No user when the request started, and none now '''

    return (getattr(request, '_log_user_id', None) is None
            and structlog.contextvars.get_contextvars().get('user_id') is None)


def _leaf_codes(errors, path, found):
    ''' The codes of the errors at one field path, added to `found` '''

    for error in errors if isinstance(errors, (list, tuple)) else [errors]:
        if not isinstance(error, str):
            continue
        code = getattr(error, 'code', None)
        if code is None:
            # a plain string a view wrote.  Deeper down it's more likely
            # the data sent back with the errors than an error
            if len(path) > 1:
                continue
            code = 'invalid'
        codes = found.setdefault('.'.join(path)[:100] or 'non_field_errors', [])
        if str(code) not in codes:
            codes.append(str(code))


def _collect_codes(errors, path, found):
    ''' Flatten DRF's nested errors into {field path: [error codes]} '''

    if isinstance(errors, dict):
        for key, value in errors.items():
            _collect_codes(value, [*path, str(key)], found)

    elif isinstance(errors, (list, tuple)) and any(isinstance(item, (dict, list, tuple)) for item in errors):
        # one entry per item of a list, e.g. a serializer with many=True
        for index, item in enumerate(errors):
            _collect_codes(item, [*path, str(index)], found)

    else:
        _leaf_codes(errors, path, found)


def _stated_reason(data):
    '''
    reason and reason_code from a body's top level detail, error or code.
    Some of DRF's own reasons quote what was sent, and are cut where they
    start to
    '''

    details = {}
    if not isinstance(data, dict):
        return details

    detail, error, code = [value if isinstance(value, str) else None
                           for value in (data.get('detail'), data.get('error'), data.get('code'))]
    reason = detail or error
    # DRF's code for its own refusals; RIDE's views put theirs in error or code
    drf_code = getattr(reason, 'code', None)
    reason_code = drf_code or (error if detail else None) or code

    # Some of DRF's sentences repeat the request: keep the fixed start of
    # those, and nothing of the one that is all Content-Type (its code
    # says as much)
    if drf_code == 'unsupported_media_type':
        reason = None
    elif drf_code == 'parse_error' or (reason and reason.startswith('CSRF Failed')):
        reason = QUOTED_PART.split(reason, maxsplit=1)[0]

    if reason:
        # scrubbed whole: an address cut in two is no longer recognised
        details['reason'] = scrub_text(reason)[:REASON_LENGTH]
    if reason_code:
        details['reason_code'] = str(reason_code)[:REASON_LENGTH]
    return details


def describe_field_errors(errors):
    '''
    invalid_fields for a serializer's errors: each failed field and its error
    codes.  Never the messages, which can quote what was sent
    '''

    details = {}
    fields = {}
    _collect_codes(errors, [], fields)
    if fields:
        details['invalid_fields'] = dict(list(fields.items())[:MAX_INVALID_FIELDS])
    if len(fields) > MAX_INVALID_FIELDS:
        details['invalid_fields_omitted'] = len(fields) - MAX_INVALID_FIELDS
    return details


def describe_refusal(data):
    '''
    Why a DRF response refused the request, from its body: reason and
    reason_code for a top level detail, error or code, otherwise
    invalid_fields
    '''

    details = _stated_reason(data)

    if not details and isinstance(data, (dict, list, tuple)):
        details = describe_field_errors(data)

    return details


def _request_fields(request, log_kwargs):
    log_kwargs.pop('request', None)  # "GET /path", the two fields below again
    log_kwargs.pop('user_agent', None)  # on request_started; nginx's line has it
    log_kwargs['method'] = request.method
    log_kwargs['path'] = request.path  # without the query string


@receiver(signals.bind_extra_request_metadata)
def bind_request_metadata(request, logger, log_kwargs, **kwargs):
    request._log_started = time.monotonic()
    # RequestMiddleware has just bound the user the request arrived with
    request._log_user_id = structlog.contextvars.get_contextvars().get('user_id')

    context = {'source': get_source(request)}

    if request.path in SKIPPED_PATHS:
        context['log_skip'] = True

    correlation_id = request.headers.get('x-correlation-id', '')
    if SANE_ID.fullmatch(correlation_id):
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
    _request_fields(request, log_kwargs)


def _finished_metadata(request, log_kwargs):
    log_kwargs['category'] = 'request'
    _request_fields(request, log_kwargs)

    # The user has been bound again from request.user, which is anonymous by
    # now after signing out, and when DRF couldn't parse the body or its CSRF
    # check failed.  The line is still about the user who sent the request
    user_id = getattr(request, '_log_user_id', None)
    if user_id is not None and structlog.contextvars.get_contextvars().get('user_id') is None:
        log_kwargs['user_id'] = user_id

    if is_background(request):
        log_kwargs['background'] = True

    match = getattr(request, 'resolver_match', None)
    if match is not None:
        log_kwargs['route'] = match.route

    started = getattr(request, '_log_started', None)
    if started is not None:
        log_kwargs['duration_ms'] = round((time.monotonic() - started) * 1000, 1)


@receiver(signals.bind_extra_request_finished_metadata)
def bind_request_finished_metadata(request, logger, response, log_kwargs, **kwargs):
    _finished_metadata(request, log_kwargs)

    if response.status_code >= 400 and isinstance(response, Response):
        log_kwargs.update(describe_refusal(response.data))


@receiver(signals.bind_extra_request_failed_metadata)
def bind_request_failed_metadata(request, logger, exception, log_kwargs, **kwargs):
    _finished_metadata(request, log_kwargs)
