import json
from datetime import datetime, timedelta, timezone

from django.contrib.auth import get_user_model
from django.core.cache import cache
from django.test import TestCase
from django.urls import resolve

from apps.shared.request_logging import REPORT_PATHS
from config.logging import REDACTED

from .utils import capture, events

URL = '/api/external-calls'
ROUTER = 'https://router.api.gov.bc.ca/route.json'
ADDRESS = 'someone@example.com'


def group(**changes):
    ''' A group of successful Route Planner calls, as the frontend reports it '''

    return {
        'service': 'route_planner', 'method': 'GET', 'url': ROUTER, 'status': 200, 'count': 84,
        'duration_ms': 142.5, 'max_duration_ms': 610, 'age_ms': 5000, 'correlation_id': 'action-1234',
        **changes,
    }


class ExternalCallsTestCase(TestCase):
    def setUp(self):
        cache.clear()  # the throttle's counts
        self.user = get_user_model().objects.create(username='reporter')
        self.client.force_login(self.user)

    def post(self, body, **kwargs):
        with capture() as logs:
            response = self.client.post(URL, body, content_type='application/json', **kwargs)
        return response, logs

    def report(self, *groups, **kwargs):
        return self.post({'calls': groups}, **kwargs)

    def line(self, **changes):
        ''' The one line logged for one group '''

        response, logs = self.report(group(**changes))
        assert response.status_code == 204, changes
        [line] = [log for log in logs if log['category'] == 'external']
        return line


class TestBrowserCalls(ExternalCallsTestCase):
    def test_successful_calls(self):
        line = self.line()

        assert (line['event'], line['log_level']) == ('external_request', 'info')
        assert (line['source'], line['service'], line['method'], line['url']) == (
            'browser', 'route_planner', 'GET', ROUTER)
        assert (line['status_code'], line['count']) == (200, 84)
        assert (line['duration_ms'], line['max_duration_ms']) == (142.5, 610)
        assert line['correlation_id'] == 'action-1234'
        assert line['user_id'] == self.user.pk
        assert 'error_type' not in line

    def test_levels(self):
        for status, error, name, level in [
            (200, None, 'external_request', 'info'),
            (304, None, 'external_request', 'info'),
            (400, None, 'external_request', 'warning'),
            (401, None, 'external_request', 'warning'),
            (429, None, 'external_request', 'warning'),
            (500, None, 'external_request', 'error'),
            (503, None, 'external_request', 'error'),
            (200, 'UnexpectedContent', 'external_request', 'warning'),
            (None, 'NetworkError', 'external_request_failed', 'error'),
            (None, 'Offline', 'external_request_failed', 'warning'),
        ]:
            line = self.line(status=status, error=error)

            assert (line['event'], line['log_level']) == (name, level), (status, error)
            assert line.get('status_code') == status
            assert line.get('error_type') == error

    def test_called_at_comes_from_the_age(self):
        called_at = datetime.fromisoformat(self.line(age_ms=60_000)['called_at'])

        assert abs(datetime.now(timezone.utc) - timedelta(minutes=1) - called_at) < timedelta(seconds=10)

    def test_action_is_the_groups_own(self):
        # the report's header is for whatever the user did last
        header = {'x-correlation-id': 'later-action'}
        response, logs = self.report(group(), group(correlation_id=None), group(correlation_id=f'{ADDRESS} x'),
                                     headers=header)

        assert response.status_code == 204
        assert [line['correlation_id'] for line in events(logs, 'external_request')] == ['action-1234', None, None]

    def test_user_without_an_organization_can_report(self):
        assert not self.user.organizations.exists()

        assert self.report(group())[0].status_code == 204


class TestUrls(ExternalCallsTestCase):
    def test_host_and_path_only(self):
        for sent, logged in [
            (f'{ROUTER}?points=-123.1,49.2&apikey=k3y', ROUTER),
            (f'{ROUTER}%3Fpoints=-123.1,49.2', ROUTER),
            (f'{ROUTER}%3fpoints=-123.1,49.2', ROUTER),
            (f'{ROUTER}#525 Superior St', ROUTER),
            ('https://someone:pa55@router.api.gov.bc.ca:8443/route.json', 'https://router.api.gov.bc.ca:8443/route.json'),
            (f'https://router.api.gov.bc.ca/{ADDRESS}', f'https://router.api.gov.bc.ca/{REDACTED}'),
            ('https://router.api.gov.bc.ca/someone%40example.com', f'https://router.api.gov.bc.ca/{REDACTED}'),
            ('https://router.api.gov.bc.ca/' + 'p' * 100_000, 'https://router.api.gov.bc.ca/' + 'p' * 171),
        ]:
            assert self.line(url=sent)['url'] == logged, sent[:80]

    def test_what_is_not_a_url_is_refused(self):
        for url in ['', 'route.json', '/route.json', 'javascript:alert(1)', 'ftp://router.api.gov.bc.ca/x',
                    'https://', 'https:///route.json', 'http://[::1', 'https://a\u2100b/x', None, 5, True,
                    ['https://a/b'], {}]:
            response, logs = self.report(group(url=url))

            assert response.status_code == 400, url
            assert not [log for log in logs if log['category'] == 'external'], url


class TestInvalidReports(ExternalCallsTestCase):
    WRONG = [
        {'service': 'someone else'}, {'service': None}, {'service': ['geocoder']},
        {'method': 'get'}, {'method': 'DELETE'}, {'method': 5},
        {'status': 99}, {'status': 600}, {'status': -1}, {'status': True}, {'status': '200'}, {'status': 200.5},
        {'status': None}, {'status': None, 'error': 'UnexpectedContent'},
        {'status': 200, 'error': 'NetworkError'}, {'status': 500, 'error': 'UnexpectedContent'},
        {'status': None, 'error': ADDRESS}, {'error': ['Offline']},
        {'count': 0}, {'count': 1.5}, {'count': True}, {'count': None}, {'count': 10 ** 9},
        {'duration_ms': -1}, {'duration_ms': '5'}, {'duration_ms': None}, {'max_duration_ms': 10 ** 12},
        {'age_ms': -1}, {'age_ms': None}, {'age_ms': 10 ** 12},
    ]

    def test_wrong_values_are_not_logged(self):
        for index, changes in enumerate(self.WRONG):
            if index % 25 == 0:
                cache.clear()
            response, logs = self.report(group(**changes))

            assert response.status_code == 400, changes
            assert not [log for log in logs if log['category'] == 'external'], changes

    def test_numbers_json_cannot_hold(self):
        for number in ['1e999', '-1e999']:
            body = json.dumps({'calls': [group(duration_ms='N')]}).replace('"N"', number)

            assert self.post(body)[0].status_code == 400, number

    def test_unusable_reports_are_refused(self):
        for body in [{}, {'calls': []}, {'calls': 'x'}, {'calls': {}}, {'calls': [None, 5, 'x', []]}, [group()]]:
            response, logs = self.post(body)

            assert response.status_code == 400, body
            assert not [log for log in logs if log['category'] == 'external'], body

    def test_valid_groups_are_logged_beside_invalid_ones(self):
        response, logs = self.report(group(count=3), group(service='nobody'), 'x', group(status=500, count=1))

        assert response.status_code == 204
        assert [line['count'] for line in events(logs, 'external_request')] == [3, 1]
        [omitted] = events(logs, 'external_calls_omitted')
        assert omitted['log_level'] == 'warning'
        assert (omitted['dropped'], omitted['invalid']) == (0, 2)

    def test_dropped_calls_are_counted(self):
        for sent, dropped in [(7, [7]), (0, []), (None, []), ('7', []), (-1, []), (True, [])]:
            response, logs = self.post({'calls': [group()], 'dropped': sent})

            assert response.status_code == 204, sent
            assert [line['dropped'] for line in events(logs, 'external_calls_omitted')] == dropped, sent

    def test_groups_past_the_limit_are_left_out(self):
        response, logs = self.report(*[group(count=i) for i in range(1, 26)])

        assert response.status_code == 204
        assert [line['count'] for line in events(logs, 'external_request')] == list(range(1, 21))
        assert events(logs, 'external_calls_omitted')[0]['invalid'] == 5

    def test_nothing_else_sent_is_logged(self):
        _, logs = self.report(group(url=f'{ROUTER}?address=525 Superior St', name='Jane', error_message=ADDRESS))

        logged = json.dumps(logs, default=str)
        for private in ('Superior', 'Jane', ADDRESS):
            assert private not in logged


class TestReportRequests(ExternalCallsTestCase):
    def level(self, logs):
        [finished] = events(logs, 'request_finished')
        return finished['log_level']

    def test_the_report_path_is_a_route(self):
        assert REPORT_PATHS == {URL}
        assert resolve(URL, urlconf='config.urls')

    def test_accepted_report_is_logged_at_debug(self):
        assert self.level(self.report(group())[1]) == 'debug'

    def test_refused_report_is_a_warning(self):
        assert self.level(self.report()[1]) == 'warning'

        self.client.logout()
        response, logs = self.report(group())
        assert response.status_code in (401, 403)
        assert self.level(logs) == 'warning'
        assert not events(logs, 'external_request')

    def test_other_reports_are_logged_as_before(self):
        with capture() as logs:
            self.client.post('/api/client-errors', {'kind': 'error', 'message': 'x'}, content_type='application/json')

        assert self.level(logs) == 'info'

    def test_post_only(self):
        assert self.client.get(URL).status_code == 405

    def test_throttled_per_user(self):
        codes = [self.report(group())[0].status_code for _ in range(31)]
        assert codes == [204] * 30 + [429]

        # with a count of its own: errors still get through
        error = {'kind': 'error', 'message': 'x is undefined'}
        assert self.client.post('/api/client-errors', error, content_type='application/json').status_code == 204
