import json
import logging
from unittest import mock

from django.conf import settings
from django.contrib.auth import get_user_model, login, logout
from django.contrib.auth.decorators import login_not_required
from django.core.exceptions import PermissionDenied
from django.http import HttpResponse
from django.test import Client, SimpleTestCase, TestCase, override_settings
from django.urls import path, resolve
from rest_framework import permissions, serializers
from rest_framework.decorators import api_view, permission_classes
from rest_framework.response import Response

from apps.shared import middleware
from apps.shared.request_logging import BACKGROUND_PATHS, describe_refusal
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


@login_not_required
def sign_in(request, pk):
    login(request, get_user_model().objects.get(pk=pk), backend='django.contrib.auth.backends.ModelBackend')
    return HttpResponse('in')


@login_not_required
def sign_out(request):
    logout(request)
    return HttpResponse('out')


@login_not_required
def sign_out_refused(request):
    logout(request)
    raise PermissionDenied


@login_not_required
def refused(request):
    raise PermissionDenied


class OwnerSerializer(serializers.Serializer):
    name = serializers.CharField()


class ItemSerializer(serializers.Serializer):
    name = serializers.CharField()


class OrderSerializer(serializers.Serializer):
    name = serializers.CharField()
    kind = serializers.ChoiceField(choices=['road', 'ferry'])
    owner = OwnerSerializer()
    items = ItemSerializer(many=True)
    tags = serializers.ListField(child=serializers.IntegerField(), required=False)


class Closed(permissions.BasePermission):
    message = 'You do not have permission to create or update an event at this location.'

    def has_permission(self, request, view):
        return False


@api_view(['GET', 'POST'])
@permission_classes([permissions.AllowAny])
def orders(request):
    OrderSerializer(data=request.data).is_valid(raise_exception=True)
    return Response({'saved': True})


@api_view(['POST'])
@permission_classes([permissions.AllowAny])
def orders_by_hand(request):
    serializer = OrderSerializer(data=request.data)
    if not serializer.is_valid():
        return Response(serializer.errors, status=400)
    return Response({'saved': True})


@api_view(['GET', 'POST'])
@permission_classes([permissions.AllowAny])
def answer(request):
    ''' Answers with the status and body the test asks for '''

    return Response(ANSWER['data'], status=ANSWER['status'])


ANSWER = {}


@api_view(['GET', 'POST'])
@permission_classes([Closed])
def closed(request):
    return Response({})


@api_view(['GET', 'POST'])
@permission_classes([permissions.IsAuthenticated])
def members(request):
    return Response({})


urlpatterns = [
    path('ok/<int:pk>', ok),
    path('boom', boom),
    path('metrics', metrics),
    path('sign-in/<int:pk>', sign_in),
    path('sign-out', sign_out),
    path('sign-out-refused', sign_out_refused),
    path('refused', refused),
    path('orders', orders),
    path('orders-by-hand', orders_by_hand),
    path('answer', answer),
    path('closed', closed),
    path('members', members),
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
        assert (finished['method'], finished['path']) == ('GET', '/ok/5')  # never the query string
        assert 'request' not in finished  # the method and path again
        assert 'user_agent' not in finished  # nginx's line has it
        assert finished['duration_ms'] >= 0
        [started] = events(logs, 'request_started')
        assert (started['method'], started['path']) == ('GET', '/ok/5')
        assert 'request' not in started
        assert 'user_agent' not in started
        assert 'test-agent' not in json.dumps(logs, default=str)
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
        middleware.insert(middleware.index('apps.shared.middleware.RequestLogMiddleware') + 1,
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


def finished_line(logs):
    [finished] = events(logs, 'request_finished')
    return finished


@override_settings(ROOT_URLCONF=__name__)
class TestRefusalReasons(TestCase):
    def answer(self, data, status=400):
        ANSWER.update(data=data, status=status)
        with capture() as logs:
            response = self.client.post('/answer', {}, content_type='application/json')

        assert response.status_code == status
        return finished_line(logs)

    def test_validation_errors_name_fields_and_codes(self):
        order = {
            'kind': 'a-private-value',
            'owner': {},
            'items': [{'name': 'first'}, {}],
            'tags': [1, 'another-private-value'],
        }

        with capture() as logs:
            response = self.client.post('/orders', order, content_type='application/json')

        assert response.status_code == 400
        finished = finished_line(logs)
        assert finished['invalid_fields'] == {
            'name': ['required'],
            'kind': ['invalid_choice'],
            'owner.name': ['required'],
            'items.1.name': ['required'],
            'tags.1': ['invalid'],
        }
        assert 'reason' not in finished
        assert finished['log_level'] == 'warning'
        # the messages quote what was sent, e.g. "a-private-value" is not a valid choice
        assert 'private-value' in json.dumps(response.json())
        assert 'private-value' not in json.dumps(logs, default=str)
        assert 'valid choice' not in json.dumps(logs, default=str)

    def test_serializer_errors_returned_by_hand(self):
        with capture() as logs:
            self.client.post('/orders-by-hand', {'name': 'x', 'kind': 'road', 'owner': {'name': 'y'}},
                             content_type='application/json')

        assert finished_line(logs)['invalid_fields'] == {'items': ['required']}

    def test_dict_written_by_a_view(self):
        # as the bulk road condition update answers when Open511 refuses some
        finished = self.answer({'open511': ['text from another service'], 'data': [{'id': 'DBC-1', 'notes': []}]})

        assert finished['invalid_fields'] == {'open511': ['invalid']}
        assert 'another service' not in json.dumps(finished, default=str)

    def test_non_field_errors(self):
        finished = self.answer([serializers.ErrorDetail('Not like this.', code='unique')])

        assert finished['invalid_fields'] == {'non_field_errors': ['unique']}

    def test_many_invalid_fields_are_cut(self):
        finished = self.answer({f'field_{number}': ['Wrong.'] for number in range(25)})

        assert len(finished['invalid_fields']) == 20
        assert finished['invalid_fields_omitted'] == 5

    def test_error_code_written_by_a_view(self):
        finished = self.answer({'error': 'unique_name'})

        assert finished['reason'] == 'unique_name'
        assert 'reason_code' not in finished
        assert 'invalid_fields' not in finished

    def test_detail_with_a_code_beside_it(self):
        finished = self.answer({'error': 'unauthorized', 'detail': 'Segment outside your service area.'}, status=403)

        assert finished['reason'] == 'Segment outside your service area.'
        assert finished['reason_code'] == 'unauthorized'

    def test_code_alone(self):
        assert self.answer({'code': 'duplicate_subscription'})['reason_code'] == 'duplicate_subscription'

    def test_long_reason_is_cut(self):
        assert self.answer({'detail': 'x' * 500})['reason'] == 'x' * 200

    def test_reason_is_scrubbed_before_it_is_cut(self):
        # cut first, the address would end "jane.doe@gov.b" and not be found
        sentence = 'x' * 185 + ' jane.doe@gov.bc.ca may not edit this.'

        reason = self.answer({'detail': sentence}, status=403)['reason']

        assert reason == ('x' * 185 + f' {REDACTED} may not edit this.')[:200]
        assert 'jane' not in reason

    def test_error_returned_as_a_response(self):
        finished = self.answer({'detail': 'Your request could not be sent. Please try again.'}, status=503)

        assert finished['reason'] == 'Your request could not be sent. Please try again.'
        assert finished['log_level'] == 'error'

    def test_permission_message(self):
        user = get_user_model().objects.create(username='refused')
        self.client.force_login(user)

        with capture() as logs:
            response = self.client.post('/closed', {}, content_type='application/json')

        assert response.status_code == 403
        finished = finished_line(logs)
        assert finished['reason'] == Closed.message
        assert finished['reason_code'] == 'permission_denied'
        assert finished['user_id'] == user.pk

    def test_nothing_added_when_the_request_worked(self):
        finished = self.answer({'detail': 'Saved.', 'error': None}, status=200)

        assert not {'reason', 'reason_code', 'invalid_fields'} & set(finished)

    def test_nothing_added_outside_drf(self):
        with capture() as logs:
            response = self.client.get('/nowhere')

        assert response.status_code == 404
        finished = finished_line(logs)
        assert finished['code'] == 404
        assert not {'reason', 'reason_code', 'invalid_fields'} & set(finished)

    def test_describe_refusal_ignores_other_bodies(self):
        for data in (None, '', 'Sorry.', 3, {}, [], {'count': 3}, {'detail': {'nested': 'thing'}}):
            assert describe_refusal(data) == {}, data


@override_settings(ROOT_URLCONF=__name__)
class TestRequestUser(TestCase):
    def setUp(self):
        self.user = get_user_model().objects.create(username='sender')
        # DRF only checks the CSRF token, reading the body to find it, when asked to
        self.client = Client(enforce_csrf_checks=True)
        self.client.force_login(self.user)
        self.client.cookies['csrftoken'] = 'a' * 32

    def test_unparsable_body_keeps_the_user(self):
        with capture() as logs:
            response = self.client.post('/orders', '{"name": ', content_type='application/json')

        assert response.status_code == 400
        finished = finished_line(logs)
        assert finished['user_id'] == self.user.pk
        assert finished['reason'] == 'JSON parse error'  # not where, or what was there
        assert finished['reason_code'] == 'parse_error'

    def test_csrf_failure_keeps_the_user(self):
        with capture() as logs:
            response = self.client.post('/orders', {}, content_type='application/json')

        assert response.status_code == 403
        finished = finished_line(logs)
        assert finished['user_id'] == self.user.pk
        assert finished['reason'] == 'CSRF Failed: CSRF token missing.'
        assert finished['reason_code'] == 'permission_denied'
        assert finished['log_level'] == 'warning'

    def refused(self, status, content_type='application/json', quoted='jane', **extra):
        with capture() as logs:
            response = self.client.generic('POST', '/orders', b'{}', content_type=content_type, **extra)

        assert response.status_code == status
        # what DRF answered repeats the request; the log must not
        assert quoted in json.dumps(response.json()).lower()
        assert quoted not in json.dumps(logs, default=str).lower()
        return finished_line(logs)

    def test_unsupported_content_type_is_not_repeated(self):
        finished = self.refused(415, content_type='text/x-private; note=jane.doe-2505550100')

        assert 'reason' not in finished
        assert finished['reason_code'] == 'unsupported_media_type'
        assert 'invalid_fields' not in finished

    def test_multipart_content_type_is_not_repeated(self):
        finished = self.refused(400, content_type='multipart/form-data; boundary=Jane Doe 2505550100 é')

        assert finished['reason'] == 'Multipart form parse error'
        assert finished['reason_code'] == 'parse_error'

    def test_charset_is_not_repeated(self):
        # DRF only reads the body as text
        finished = self.refused(400, content_type='application/json; charset=BZ2-Codec', quoted='bz2')

        assert finished['reason'] == 'Unsupported charset'
        assert finished['reason_code'] == 'parse_error'

    def test_origin_is_not_repeated(self):
        finished = self.refused(403, headers={'origin': 'https://jane-doe.example'})

        assert finished['reason'] == 'CSRF Failed: Origin checking failed'
        assert finished['reason_code'] == 'permission_denied'

    def test_referer_is_not_repeated(self):
        finished = self.refused(403, secure=True, headers={'referer': 'https://other.example/jane-doe?key=secret'})

        assert finished['reason'] == 'CSRF Failed: Referer checking failed'

    def test_csrf_reason_that_quotes_nothing_is_whole(self):
        with capture() as logs:
            self.client.post('/orders', {}, content_type='application/json', headers={'x-csrftoken': 'short'})

        assert finished_line(logs)['reason'] == (
            "CSRF Failed: CSRF token from the 'X-Csrftoken' HTTP header has incorrect length.")

    def test_sign_out_keeps_the_user(self):
        with capture() as logs:
            self.client.get('/sign-out')

        assert finished_line(logs)['user_id'] == self.user.pk

    def test_sign_in_has_the_new_user(self):
        client = Client()

        with capture() as logs:
            client.get(f'/sign-in/{self.user.pk}')

        assert finished_line(logs)['user_id'] == self.user.pk

    def test_failed_request_keeps_the_user(self):
        self.client.raise_request_exception = False

        with capture() as logs, self.settings(MIDDLEWARE=[*settings.MIDDLEWARE, f'{__name__}.SignOutThenFail']):
            self.client.get('/ok/5')

        [failed] = events(logs, 'request_failed')
        assert failed['user_id'] == self.user.pk

    def test_signed_out_request_has_no_user(self):
        with capture() as logs:
            Client().get('/ok/5')

        assert finished_line(logs)['user_id'] is None


class SignOutThenFail:
    def __init__(self, get_response):
        self.get_response = get_response

    def __call__(self, request):
        logout(request)
        raise RuntimeError('failed after signing out')


@override_settings(ROOT_URLCONF=__name__)
class TestBackgroundRequests(TestCase):
    BACKGROUND = {'x-background': '1'}

    def setUp(self):
        # the requests made here stand in for the map's poll
        polled = mock.patch.object(middleware, 'BACKGROUND_PATHS', {'/ok/5', '/nowhere', '/answer', '/boom'})
        polled.start()
        self.addCleanup(polled.stop)

    def test_the_polled_paths_are_routes(self):
        assert BACKGROUND_PATHS == {'/api/events/internal'}
        for polled in BACKGROUND_PATHS:
            assert resolve(polled, urlconf='config.urls')

    def test_polls_are_logged_at_debug(self):
        for method in ('get', 'head'):
            with capture() as logs:
                getattr(self.client, method)('/ok/5', headers=self.BACKGROUND)

            finished = finished_line(logs)
            assert finished['log_level'] == 'debug', method
            assert finished['background'] is True
            assert (finished['code'], finished['route']) == (200, 'ok/<int:pk>')

    def test_other_requests_are_logged_as_before(self):
        # straight after a poll: the level is each request's own
        self.client.get('/ok/5', headers=self.BACKGROUND)

        with capture() as logs:
            self.client.get('/ok/5')

        finished = finished_line(logs)
        assert finished['log_level'] == 'info'
        assert 'background' not in finished

    def test_header_only_quietens_the_polled_paths(self):
        # a read of anything else is logged whatever the client says
        user = get_user_model().objects.create(username='reader')
        self.client.force_login(user)

        for method in ('get', 'head'):
            with capture() as logs:
                getattr(self.client, method)('/ok/6', headers=self.BACKGROUND)

            finished = finished_line(logs)
            assert finished['log_level'] == 'info', method
            assert finished['background'] is True
            assert finished['user_id'] == user.pk

    def test_header_must_be_1(self):
        with capture() as logs:
            self.client.get('/ok/5', headers={'x-background': 'yes'})

        finished = finished_line(logs)
        assert finished['log_level'] == 'info'
        assert 'background' not in finished

    def test_header_never_hides_a_write(self):
        for method in ('post', 'put', 'patch', 'delete'):
            with capture() as logs:
                getattr(self.client, method)('/ok/5', headers=self.BACKGROUND)

            finished = finished_line(logs)
            assert finished['log_level'] == 'info', method
            assert finished['background'] is True

    def test_header_never_hides_a_refusal(self):
        with capture() as logs:
            self.client.get('/nowhere', headers=self.BACKGROUND)

        finished = finished_line(logs)
        assert (finished['code'], finished['log_level']) == (404, 'warning')
        assert finished['background'] is True

    def test_header_never_hides_an_error_response(self):
        ANSWER.update(data={'detail': 'Not now.'}, status=503)

        with capture() as logs:
            self.client.get('/answer', headers=self.BACKGROUND)

        finished = finished_line(logs)
        assert (finished['code'], finished['log_level']) == (503, 'error')
        assert finished['background'] is True

    def test_header_never_hides_a_failure(self):
        self.client.raise_request_exception = False

        with capture() as logs:
            self.client.get('/boom', headers=self.BACKGROUND)

        [failed] = events(logs, 'request_failed')
        assert failed['log_level'] == 'error'
        assert failed['background'] is True


@override_settings(ROOT_URLCONF=__name__)
class TestExpectedRefusals(TestCase):
    def sign_in(self):
        user = get_user_model().objects.create(username='member')
        self.client.force_login(user)
        return user

    def level(self, method, url):
        with capture() as logs:
            response = getattr(self.client, method)(url)

        return response.status_code, finished_line(logs)['log_level']

    def test_signed_out_read_is_info(self):
        with capture() as logs:
            response = self.client.get('/members')

        assert response.status_code == 403
        finished = finished_line(logs)
        assert finished['log_level'] == 'info'
        assert finished['user_id'] is None
        assert finished['reason_code'] == 'not_authenticated'

    def test_signed_out_head_and_plain_django_refusals_too(self):
        assert self.level('head', '/members') == (403, 'info')
        assert self.level('get', '/refused') == (403, 'info')

    def test_signed_out_write_is_a_warning(self):
        assert self.level('post', '/members') == (403, 'warning')

    def test_signed_in_refusal_is_a_warning(self):
        self.sign_in()

        assert self.level('get', '/closed') == (403, 'warning')
        assert self.level('get', '/refused') == (403, 'warning')

    def test_refusal_while_signing_out_is_a_warning(self):
        user = self.sign_in()

        with capture() as logs:
            response = self.client.get('/sign-out-refused')

        assert response.status_code == 403
        finished = finished_line(logs)
        assert finished['log_level'] == 'warning'
        assert finished['user_id'] == user.pk

    def test_other_signed_out_refusals_are_warnings(self):
        assert self.level('get', '/nowhere') == (404, 'warning')
        assert self.level('get', '/orders') == (400, 'warning')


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
