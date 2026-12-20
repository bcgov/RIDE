import json
from unittest import mock

from django.contrib.auth import get_user_model
from django.core.cache import cache
from django.test import TestCase

from config.logging import REDACTED

from .utils import capture, events

URL = '/api/client-errors'
ADDRESS = 'someone@example.com'


class TestClientErrors(TestCase):
    def setUp(self):
        cache.clear()  # the throttle's counts
        self.user = get_user_model().objects.create(username='reporter')

    def post(self, body, **kwargs):
        return self.client.post(URL, body, content_type='application/json', **kwargs)

    def test_error_is_logged(self):
        self.client.force_login(self.user)

        with capture() as logs:
            response = self.post({
                'kind': 'unhandledrejection',
                'message': 'x is undefined',
                'stack': 'TypeError: x is undefined\n    at save (index.js:10:5)',
                'page': '/events',
                'typed': 'not part of a report',
            }, headers={'x-correlation-id': 'action-1234'})

        assert response.status_code == 204
        [line] = events(logs, 'client_error')
        assert line['log_level'] == 'warning'
        assert line['category'] == 'client'
        assert line['kind'] == 'unhandledrejection'
        assert line['error'] == 'x is undefined'
        assert line['stack'] == 'TypeError: x is undefined\n    at save (index.js:10:5)'
        assert line['page'] == '/events'
        assert line['user_id'] == self.user.pk
        assert line['correlation_id'] == 'action-1234'
        assert 'not part of a report' not in json.dumps(logs, default=str)

    def test_fields_are_cut_to_length(self):
        self.client.force_login(self.user)

        with capture() as logs:
            response = self.post({
                'kind': 'error',
                'message': 'm' * 600,
                'stack': 's' * 5000,
                'page': '/' + 'p' * 300,
            })

        assert response.status_code == 204
        [line] = events(logs, 'client_error')
        assert line['error'] == 'm' * 500
        assert line['stack'] == 's' * 4000
        assert line['page'] == '/' + 'p' * 199

    def test_page_is_the_path_only(self):
        self.client.force_login(self.user)

        with capture() as logs:
            self.post({'kind': 'boundary', 'message': 'broken', 'page': '/users/?grant=5#top'})

        [line] = events(logs, 'client_error')
        assert line['page'] == '/users/'
        assert line['stack'] is None

    def test_page_that_is_not_a_path_is_dropped(self):
        self.client.force_login(self.user)

        for page in [f'{ADDRESS} 250-555-0100', 'https://example.com/events', 'events', '?grant=5', 5]:
            with capture() as logs:
                response = self.post({'kind': 'error', 'message': 'x is undefined', 'page': page})

            assert response.status_code == 204, page
            [line] = events(logs, 'client_error')
            assert line['page'] is None, page

    def test_addresses_are_scrubbed(self):
        self.client.force_login(self.user)

        with capture() as logs:
            self.post({
                'kind': 'error',
                'message': f'No user {ADDRESS} found',
                'stack': f'Error: No user {ADDRESS} found\n    at save (index.js:10:5)',
                'page': f'/users/{ADDRESS}/edit',
            })

        [line] = events(logs, 'client_error')
        assert line['error'] == f'No user {REDACTED} found'
        assert line['stack'] == f'Error: No user {REDACTED} found\n    at save (index.js:10:5)'
        assert line['page'] == f'/users/{REDACTED}/edit'

    def test_address_across_the_cut_is_scrubbed(self):
        self.client.force_login(self.user)

        # cut to length first, these would end "someone@ex" and "someon"
        with capture() as logs:
            self.post({
                'kind': 'error',
                'message': 'm ' * 245 + ADDRESS + ' was not found',
                'stack': 's ' * 1997 + ADDRESS + ' was not found',
                'page': '/' + 'p' * 190 + '/' + ADDRESS,
            })

        [line] = events(logs, 'client_error')
        assert line['error'] == 'm ' * 245 + REDACTED
        assert line['stack'] == 's ' * 1997 + REDACTED[:6]
        assert line['page'] == '/' + 'p' * 190 + '/' + REDACTED[:8]

    def test_address_the_frontend_cut_is_scrubbed(self):
        self.client.force_login(self.user)

        with capture() as logs:
            self.post({
                'kind': 'error',
                'message': ('m ' * 245 + ADDRESS)[:500],
                'stack': ('s ' * 1995 + ADDRESS)[:4000],
            })
            self.post({'kind': 'error', 'message': 'Unexpected token @', 'stack': '@media is not allowed here'})

        [cut, whole] = events(logs, 'client_error')
        assert cut['error'] == 'm ' * 245 + REDACTED
        assert cut['stack'] == 's ' * 1995 + REDACTED
        assert whole['error'] == 'Unexpected token @'
        assert whole['stack'] == '@media is not allowed here'

    def test_only_the_start_of_long_text_is_scrubbed(self):
        self.client.force_login(self.user)

        with mock.patch('apps.shared.views.scrub_text', side_effect=lambda text: text) as scrub_text:
            with capture() as logs:
                self.post({'kind': 'error', 'message': 'm' * 100000, 'stack': 's' * 100000, 'page': '/' + 'p' * 100000})

        [line] = events(logs, 'client_error')
        assert (len(line['error']), len(line['stack']), len(line['page'])) == (500, 4000, 200)
        assert sorted(len(call.args[0]) for call in scrub_text.call_args_list) == [520, 820, 4320]

    def test_needs_a_signed_in_user(self):
        with capture() as logs:
            response = self.post({'kind': 'error', 'message': 'x is undefined'})

        assert response.status_code in (401, 403)
        assert not events(logs, 'client_error')

    def test_user_without_an_organization_can_report(self):
        assert not self.user.organizations.exists()
        self.client.force_login(self.user)

        assert self.post({'kind': 'error', 'message': 'x is undefined'}).status_code == 204

    def test_post_only(self):
        self.client.force_login(self.user)

        assert self.client.get(URL).status_code == 405

    def test_invalid_reports_are_refused(self):
        self.client.force_login(self.user)

        for body in [
            {'kind': 'warning', 'message': 'x is undefined'},
            {'kind': ['error'], 'message': 'x is undefined'},
            {'message': 'x is undefined'},
            {'kind': 'error'},
            {'kind': 'error', 'message': '   '},
            {'kind': 'error', 'message': {'text': 'x is undefined'}},
            ['error', 'x is undefined'],
        ]:
            with capture() as logs:
                response = self.post(body)

            assert response.status_code == 400, body
            assert not events(logs, 'client_error'), body

    def test_throttled_per_user(self):
        self.client.force_login(self.user)

        with capture() as logs:
            codes = [self.post({'kind': 'error', 'message': f'error {i}'}).status_code for i in range(21)]

        assert codes == [204] * 20 + [429]
        assert len(events(logs, 'client_error')) == 20

        # someone else's reports still get through
        other = get_user_model().objects.create(username='other')
        self.client.force_login(other)
        assert self.post({'kind': 'error', 'message': 'x is undefined'}).status_code == 204
