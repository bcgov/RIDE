'''
The two middleware behind the request lines in the log (see
apps.shared.request_logging for the fields they carry).

RequestContextMiddleware runs before anything that can refuse or fail a
request, so what Django logs about a wrong Host header, or the database being
down while the user is loaded, carries the request's request_id and ip like
everything else.  It also keeps one request's context out of the next, and
logs request_aborted when the worker is stopped part way through a request.

RequestLogMiddleware is django-structlog's RequestMiddleware with RIDE's
choice of level for request_finished.
'''

import contextvars
import logging
import uuid

import structlog
from django_structlog.middlewares import RequestMiddleware

from .request_logging import BACKGROUND_PATHS, REPORT_PATHS, SANE_ID, is_background, signed_out

logger = structlog.get_logger(__name__)

# The request whose line is being written: _log_level_for_status_code is only
# given the status.  Not an attribute of the middleware, which every thread
# serving requests shares
_finishing = contextvars.ContextVar('request_log_finishing', default=None)


class RequestContextMiddleware:
    def __init__(self, get_response):
        self.get_response = get_response

    def __call__(self, request):
        # left behind by a request that failed before its context was cleared
        structlog.contextvars.clear_contextvars()

        # One id for the request: nginx's, or a new one when there's no nginx
        # or the header isn't an id.  Written back for django-structlog, which
        # reads the header again
        request_id = request.META.get('HTTP_X_REQUEST_ID', '')
        if not SANE_ID.fullmatch(request_id):
            request_id = str(uuid.uuid4())
        request.META['HTTP_X_REQUEST_ID'] = request_id
        structlog.contextvars.bind_contextvars(request_id=request_id)
        RequestMiddleware.bind_ip(request)  # the same address it binds later

        try:
            return self.get_response(request)
        except BaseException as error:
            # Django answers every Exception itself.  What gets here is the
            # worker being stopped: gunicorn's timeout raises SystemExit in
            # the view.  gunicorn logs the traceback, but only once this
            # request's context is gone, so say whose request it was
            if not isinstance(error, Exception):
                logger.error('request_aborted', category='request', method=request.method,
                             path=request.path, error_type=type(error).__name__)
            raise
        finally:
            # nothing the worker logs between requests is this request's
            structlog.contextvars.clear_contextvars()


class RequestLogMiddleware(RequestMiddleware):
    def handle_response(self, request, response):
        context = structlog.contextvars.get_contextvars()

        token = _finishing.set(request)
        try:
            super().handle_response(request, response)
        finally:
            _finishing.reset(token)

        # The context is cleared now, but the middleware before this one can
        # still fail (e.g. saving the session): bind it again for those lines.
        # Not log_skip, which is for the request's own lines
        context.pop('log_skip', None)
        if context:
            structlog.contextvars.bind_contextvars(**context)

    def _log_level_for_status_code(self, status_code):
        level = super()._log_level_for_status_code(status_code)

        request = _finishing.get()
        if request is None:
            return level

        # A report that was accepted is in the log already, as the lines it
        # was sent to write.  The one write this quietens, whatever its headers
        if status_code < 400 and request.method == 'POST' and request.path in REPORT_PATHS:
            return logging.DEBUG

        if request.method not in ('GET', 'HEAD'):
            return level

        # The map polls every few seconds, which would bury everything else.
        # X-Background is only the client's word, so it quietens reads that
        # worked on the paths the frontend polls and nothing more: it must
        # never hide a write, an error or a read of anything else
        if status_code < 400 and is_background(request) and request.path in BACKGROUND_PATHS:
            return logging.DEBUG

        # Signed-out pages ask for things only users may read; that's not a
        # user being refused
        if status_code in (401, 403) and signed_out(request):
            return logging.INFO

        return level
