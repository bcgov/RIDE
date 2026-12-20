import logging
import uuid
from contextlib import contextmanager
from unittest import mock

import structlog
from django.conf import settings
from django.contrib.auth import get_user_model
from django.contrib.auth.decorators import login_not_required
from django.db import OperationalError
from django.http import HttpResponse
from django.test import RequestFactory, TestCase, override_settings
from django.urls import path

from apps.shared.middleware import RequestContextMiddleware, RequestLogMiddleware
from .utils import capture, events

logger = structlog.get_logger(__name__)

CONTEXT = 'apps.shared.middleware.RequestContextMiddleware'
REQUEST_LOG = 'apps.shared.middleware.RequestLogMiddleware'
AUTHENTICATION = 'django.contrib.auth.middleware.AuthenticationMiddleware'


@login_not_required
def ok(request):
    logger.info('view_ran')
    return HttpResponse('ok')


@login_not_required
def metrics(request):
    return HttpResponse('metrics')


@login_not_required
def stopped(request):
    # what gunicorn's timeout does to the worker in the middle of a view
    raise SystemExit(1)


urlpatterns = [
    path('ok', ok),
    path('metrics', metrics),
    path('stopped', stopped),
]


class FailsAfterTheResponse:
    ''' Fails once the view has answered, as saving the session can '''

    def __init__(self, get_response):
        self.get_response = get_response

    def __call__(self, request):
        self.get_response(request)
        raise RuntimeError('could not save')


@contextmanager
def plain_logging(name):
    '''
    What a standard `logging` logger is given, each line with the context
    bound when it was logged.  The logger's level and filters are set aside:
    this is about the context, not what LOGGING does with the line
    '''

    lines = []

    class Collect(logging.Handler):
        def emit(self, record):
            lines.append({**structlog.contextvars.get_contextvars(), 'event': record.getMessage()})

    target = logging.getLogger(name)
    handler = Collect()
    level, filters, propagate = target.level, target.filters, target.propagate
    target.addHandler(handler)
    target.setLevel(logging.DEBUG)
    target.filters, target.propagate = [], False
    try:
        yield lines
    finally:
        target.removeHandler(handler)
        target.setLevel(level)
        target.filters, target.propagate = filters, propagate


def database_gone(request):
    raise OperationalError('gone')


def is_uuid(value):
    return str(uuid.UUID(value)) == value


@override_settings(ROOT_URLCONF=__name__)
class TestRequestContext(TestCase):
    def tearDown(self):
        structlog.contextvars.clear_contextvars()

    def test_middleware_order(self):
        middleware = settings.MIDDLEWARE

        # only Prometheus, which logs nothing, is ahead of it
        assert middleware.index(CONTEXT) == 1
        assert middleware[0] == 'django_prometheus.middleware.PrometheusBeforeMiddleware'
        assert middleware.index(REQUEST_LOG) > middleware.index(AUTHENTICATION)  # for the user
        assert 'django_structlog.middlewares.RequestMiddleware' not in middleware

    def test_one_request_id_for_every_line(self):
        with capture() as logs:
            self.client.get('/ok', headers={'x-request-id': 'a1b2c3d4e5f60718293a4b5c6d7e8f90'})

        assert [log['event'] for log in logs] == ['request_started', 'view_ran', 'request_finished']
        assert {log['request_id'] for log in logs} == {'a1b2c3d4e5f60718293a4b5c6d7e8f90'}
        assert {log['ip'] for log in logs} == {'127.0.0.1'}

    def test_request_id_made_when_missing(self):
        with capture() as logs:
            self.client.get('/ok')

        [request_id] = {log['request_id'] for log in logs}
        assert is_uuid(request_id)

    def test_request_id_replaced_when_it_is_not_an_id(self):
        for sent in ('short', 'x' * 65, 'an id; with "things" in it', 'line\tbreak-12345'):
            with capture() as logs:
                self.client.get('/ok', headers={'x-request-id': sent})

            [request_id] = {log['request_id'] for log in logs}
            assert is_uuid(request_id), sent

    def test_ip_is_the_forwarded_address(self):
        # nginx sets X-Forwarded-For to the client's address
        with capture() as logs:
            self.client.get('/ok', headers={'x-forwarded-for': '142.34.1.9'})

        assert {log['ip'] for log in logs} == {'142.34.1.9'}

    def test_wrong_host_is_logged_with_the_request(self):
        # refused by CommonMiddleware, long before RequestLogMiddleware
        with plain_logging('django.security.DisallowedHost') as django_lines:
            response = self.client.get('/ok', headers={
                'host': 'not-ride.example',
                'x-request-id': 'nginx-request-id',
            })

        assert response.status_code == 400
        [refused] = django_lines
        assert 'not-ride.example' in refused['event']
        assert refused['request_id'] == 'nginx-request-id'
        assert refused['ip'] == '127.0.0.1'
        assert structlog.contextvars.get_contextvars() == {}

    def test_context_left_by_an_earlier_request_is_cleared(self):
        structlog.contextvars.bind_contextvars(request_id='the-last-request', user_id=61,
                                               admin_action='delete_selected')

        with capture() as logs:
            self.client.get('/ok')

        assert len(logs) == 3
        for log in logs:
            assert log['request_id'] != 'the-last-request'
            assert log['user_id'] is None
            assert 'admin_action' not in log

    def test_nothing_is_left_bound_after_a_request(self):
        self.client.get('/ok')

        assert structlog.contextvars.get_contextvars() == {}

    def test_failure_while_loading_the_user(self):
        # the database going away while the session's user is read
        self.client.raise_request_exception = False

        with mock.patch.object(RequestLogMiddleware, 'bind_user_id', side_effect=database_gone), \
                plain_logging('django.request') as django_lines:
            response = self.client.get('/ok', headers={'x-request-id': 'nginx-request-id'})

        assert response.status_code == 500

        # django-structlog never got to log it; Django's line has the traceback
        [failed] = django_lines
        assert failed['request_id'] == 'nginx-request-id'
        assert failed['ip'] == '127.0.0.1'

        # and the worker's next lines aren't the request's
        assert structlog.contextvars.get_contextvars() == {}

    def test_failure_after_the_request_line_keeps_the_ids(self):
        self.client.raise_request_exception = False
        middleware = [*settings.MIDDLEWARE]
        middleware.insert(middleware.index(REQUEST_LOG), f'{__name__}.FailsAfterTheResponse')

        with self.settings(MIDDLEWARE=middleware), capture() as logs:
            response = self.client.get('/ok', headers={'x-request-id': 'nginx-request-id'})

        assert response.status_code == 500
        [finished] = events(logs, 'request_finished')
        [failed] = events(logs, 'request_failed')
        assert finished['code'] == 200
        assert failed['exc_info'] is True
        assert failed['request_id'] == finished['request_id'] == 'nginx-request-id'
        assert failed['ip'] == '127.0.0.1'
        assert structlog.contextvars.get_contextvars() == {}

    def test_failure_after_the_request_line_keeps_the_rest_too(self):
        user = get_user_model().objects.create(username='saver')
        self.client.force_login(user)
        self.client.raise_request_exception = False
        middleware = [*settings.MIDDLEWARE]
        middleware.insert(middleware.index(REQUEST_LOG), f'{__name__}.FailsAfterTheResponse')

        with self.settings(MIDDLEWARE=middleware), capture() as logs:
            self.client.get('/ok', headers={'x-correlation-id': 'action-1234'})

        [finished] = events(logs, 'request_finished')
        [failed] = events(logs, 'request_failed')
        assert len(finished['session_id']) == 16
        for field in ('request_id', 'ip', 'user_id', 'source', 'correlation_id', 'session_id'):
            assert failed[field] == finished[field], field
        assert failed['correlation_id'] == 'action-1234'
        assert structlog.contextvars.get_contextvars() == {}

    def test_failure_after_an_unlogged_request_is_logged(self):
        # /metrics keeps its own lines out of the log, not what goes wrong after them
        self.client.raise_request_exception = False
        middleware = [*settings.MIDDLEWARE]
        middleware.insert(middleware.index(REQUEST_LOG), f'{__name__}.FailsAfterTheResponse')

        with self.settings(MIDDLEWARE=middleware), capture() as logs:
            response = self.client.get('/metrics', headers={'x-request-id': 'nginx-request-id'})

        assert response.status_code == 500
        [failed] = logs
        assert failed['event'] == 'request_failed'
        assert failed['request_id'] == 'nginx-request-id'
        assert 'log_skip' not in failed

    def test_stopped_worker_says_whose_request_it_was(self):
        user = get_user_model().objects.create(username='waiting')
        self.client.force_login(user)

        with capture() as logs, self.assertRaises(SystemExit):
            self.client.post('/stopped?term=private', headers={
                'x-request-id': 'nginx-request-id',
                'x-correlation-id': 'action-1234',
            })

        assert [log['event'] for log in logs] == ['request_started', 'request_aborted']
        aborted = logs[-1]
        assert aborted['log_level'] == 'error'
        assert aborted['category'] == 'request'
        assert (aborted['method'], aborted['path']) == ('POST', '/stopped')  # never the query string
        assert aborted['error_type'] == 'SystemExit'
        assert aborted['request_id'] == 'nginx-request-id'
        assert aborted['ip'] == '127.0.0.1'
        assert aborted['user_id'] == user.pk
        assert aborted['source'] == 'api'
        assert aborted['correlation_id'] == 'action-1234'
        assert len(aborted['session_id']) == 16
        assert 'exc_info' not in aborted  # gunicorn logs the traceback
        assert structlog.contextvars.get_contextvars() == {}

    def test_only_a_stopped_worker_is_an_aborted_request(self):
        # Django answers these before they get this far, and logs them itself
        with capture() as logs, self.assertRaises(OperationalError):
            RequestContextMiddleware(database_gone)(RequestFactory().get('/ok'))

        assert logs == []
        assert structlog.contextvars.get_contextvars() == {}

    def test_level_outside_a_request_is_the_usual_one(self):
        middleware = RequestLogMiddleware(lambda request: None)

        assert middleware._log_level_for_status_code(200) == logging.INFO
        assert middleware._log_level_for_status_code(403) == logging.WARNING
        assert middleware._log_level_for_status_code(500) == logging.ERROR

    def test_metrics_requests_stay_unlogged(self):
        with capture() as logs:
            response = self.client.get('/metrics')

        assert response.status_code == 200
        assert logs == []
