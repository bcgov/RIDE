import json
import logging

from django.conf import settings
from django.contrib.auth import get_user_model
from django.contrib.auth.decorators import login_not_required
from django.http import HttpResponse
from django.test import SimpleTestCase, TestCase, override_settings
from django.urls import path

from config.logging import REDACTED, build_formatter, redact
from .utils import capture, events


@login_not_required
def ok(request, pk):
    return HttpResponse('ok')


@login_not_required
def boom(request):
    raise ValueError('boom')


@login_not_required
def metrics(request):
    return HttpResponse('metrics')


class RaisingMiddleware:
    ''' Fails outside the view, as a session save can when the database is down '''

    def __init__(self, get_response):
        self.get_response = get_response

    def __call__(self, request):
        response = self.get_response(request)
        if request.path == '/ok/7':
            raise RuntimeError('middleware failed')
        return response


urlpatterns = [
    path('ok/<int:pk>', ok),
    path('boom', boom),
    path('metrics', metrics),
]


@override_settings(ROOT_URLCONF=__name__)
class TestRequestLogging(TestCase):
    def test_request_finished(self):
        user = get_user_model().objects.create(username='logger')
        self.client.force_login(user)

        with capture() as logs:
            self.client.get('/ok/5?term=private', headers={
                'x-request-id': 'nginx-request-id',
                'x-correlation-id': 'action-1234',
                'user-agent': 'test-agent',
            })

        [finished] = events(logs, 'request_finished')
        assert finished['request_id'] == 'nginx-request-id'
        assert finished['correlation_id'] == 'action-1234'
        assert finished['user_id'] == user.pk
        assert finished['source'] == 'api'
        assert finished['category'] == 'request'
        assert finished['component'] == 'web'
        assert len(finished['session_id']) == 16
        assert finished['code'] == 200
        assert finished['route'] == 'ok/<int:pk>'
        assert finished['request'] == 'GET /ok/5'  # never the query string
        assert finished['user_agent'] == 'test-agent'
        assert finished['duration_ms'] >= 0
        assert 'private' not in json.dumps(logs, default=str)

    def test_invalid_correlation_id_ignored(self):
        with capture() as logs:
            self.client.get('/ok/5', headers={'x-correlation-id': 'not valid; drop table'})

        [finished] = events(logs, 'request_finished')
        assert 'correlation_id' not in finished

    def test_failed_request_logs_one_traceback(self):
        self.client.raise_request_exception = False

        with capture() as logs:
            response = self.client.get('/boom')

        assert response.status_code == 500
        [failed] = events(logs, 'request_failed')
        assert failed['route'] == 'boom'
        assert failed['exc_info'] is True
        assert not events(logs, 'request_finished')

    def test_traceback_outside_the_view(self):
        # django-structlog logs exceptions raised in middleware too, so
        # django.request can stay off
        self.client.raise_request_exception = False
        middleware = [*settings.MIDDLEWARE]
        middleware.insert(middleware.index('django_structlog.middlewares.RequestMiddleware') + 1,
                          f'{__name__}.RaisingMiddleware')

        with self.settings(MIDDLEWARE=middleware), capture() as logs:
            response = self.client.get('/ok/7')

        assert response.status_code == 500
        [failed] = events(logs, 'request_failed')
        assert failed['exc_info'] is True

    def test_metrics_requests_not_logged(self):
        with capture() as logs:
            self.client.get('/metrics')

        assert logs == []

    def test_admin_source(self):
        with capture() as logs:
            self.client.get('/admin/')

        assert {log['source'] for log in logs} == {'admin'}


class TestFormatting(SimpleTestCase):
    def test_redaction(self):
        event = redact(None, 'info', {
            'event': 'x', 'password': 'p', 'id_token': 't', 'email': 'e', 'user_email': 'e',
            'first_name': 'f', 'phone_number': 'n', 'X-API-KEY': 'k', 'api_key': 'k',
            'user_id': 1, 'emails_sent': 3, 'task_name': 'n',
        })

        assert event['user_id'] == 1
        assert event['emails_sent'] == 3
        assert event['task_name'] == 'n'
        for key in ('password', 'id_token', 'email', 'user_email', 'first_name', 'phone_number', 'api_key'):
            assert event[key] == REDACTED, key

    def test_stdlib_records_are_json_with_traceback(self):
        config = build_formatter('json')
        formatter = config.pop('()')(**config)
        try:
            raise ValueError('bad')
        except ValueError:
            record = logging.LogRecord('apps.test', logging.ERROR, __file__, 1, 'failed %s', ('here',), True)
            record.exc_info = __import__('sys').exc_info()

        line = formatter.format(record)
        data = json.loads(line)
        assert '\n' not in line
        assert data['event'] == 'failed here'
        assert data['level'] == 'error'
        assert data['logger'] == 'apps.test'
        assert 'ValueError: bad' in data['exception']
