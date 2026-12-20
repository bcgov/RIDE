import json
from unittest.mock import patch

import requests
from allauth.socialaccount import app_settings
from allauth.socialaccount.adapter import get_adapter
from django.test import SimpleTestCase, TestCase

from .utils import capture, events

LOGIN_URL = '/accounts/oidc/idir/login/'
WELL_KNOWN = '/.well-known/openid-configuration'


def answer(status, body=b'{}'):
    response = requests.Response()
    response.status_code = status
    response._content = body
    return response


class TestKeycloakSession(SimpleTestCase):
    ''' The session allauth gets from the adapter for its calls to Keycloak '''

    token_url = 'https://keycloak.example/realms/ride/protocol/openid-connect/token'

    def test_calls_are_logged_without_their_contents(self):
        with patch('requests.Session.request', return_value=answer(200)) as send, capture() as logs:
            with get_adapter().get_requests_session() as session:
                session.get('https://keycloak.example/realms/ride/userinfo?access_token=query-secret',
                            headers={'Authorization': 'Bearer header-secret'})
                session.request('POST', self.token_url, data={'code': 'code-secret', 'client_secret': 'body-secret'})

        userinfo, token = events(logs, 'external_request')
        assert (userinfo['log_level'], userinfo['category'], userinfo['service']) == ('info', 'external', 'keycloak')
        assert (userinfo['method'], userinfo['url']) == ('GET', 'https://keycloak.example/realms/ride/userinfo')
        assert (userinfo['status_code'], userinfo['duration_ms'] >= 0) == (200, True)
        assert (token['method'], token['url'], token['service']) == ('POST', self.token_url, 'keycloak')
        assert 'secret' not in str(logs)

        # what allauth asked for is what was sent
        assert send.call_args.args == ('POST', self.token_url)
        assert send.call_args.kwargs['data'] == {'code': 'code-secret', 'client_secret': 'body-secret'}

    def test_allauth_timeout_is_kept(self):
        with patch('requests.Session.request', return_value=answer(200)) as send:
            session = get_adapter().get_requests_session()
            session.get(self.token_url)
            session.post(self.token_url, timeout=2)

        first, second = send.call_args_list
        assert first.kwargs['timeout'] == app_settings.REQUESTS_TIMEOUT
        assert second.kwargs['timeout'] == 2

    def test_unreachable(self):
        error = requests.ConnectionError(f'Max retries exceeded with url: {self.token_url}?code=query-secret')

        with patch('requests.Session.request', side_effect=error), capture() as logs:
            with self.assertRaises(requests.ConnectionError):
                get_adapter().get_requests_session().post(self.token_url, data={'code': 'code-secret'})

        [failed] = events(logs, 'external_request_failed')
        assert (failed['log_level'], failed['category'], failed['service']) == ('error', 'external', 'keycloak')
        assert (failed['method'], failed['url'], failed['error_type']) == ('POST', self.token_url, 'ConnectionError')
        assert 'secret' not in str(logs)


class TestSignInWithKeycloakDown(TestCase):
    ''' Starting a sign in, which begins by fetching Keycloak's OpenID configuration '''

    def setUp(self):
        super().setUp()
        self.client.raise_request_exception = False

    def test_server_error_names_keycloak(self):
        with patch('requests.Session.request', return_value=answer(500)), capture() as logs:
            self.client.post(LOGIN_URL)

        [call] = events(logs, 'external_request')
        assert (call['log_level'], call['category'], call['service']) == ('error', 'external', 'keycloak')
        assert (call['method'], call['status_code']) == ('GET', 500)
        assert call['url'].endswith(WELL_KNOWN)

    def test_unreachable_names_keycloak(self):
        with patch('requests.Session.request', side_effect=requests.ConnectionError('refused')), capture() as logs:
            self.client.post(LOGIN_URL)

        [call] = events(logs, 'external_request_failed')
        assert (call['log_level'], call['service'], call['error_type']) == ('error', 'keycloak', 'ConnectionError')
        assert call['url'].endswith(WELL_KNOWN)

    def test_sign_in_still_redirects_to_keycloak(self):
        endpoints = 'https://keycloak.example/realms/ride/protocol/openid-connect'
        config = json.dumps({'authorization_endpoint': f'{endpoints}/auth', 'token_endpoint': f'{endpoints}/token'})

        with patch('requests.Session.request', return_value=answer(200, config.encode())), capture() as logs:
            response = self.client.post(LOGIN_URL)

        assert response.status_code == 302
        assert response['Location'].startswith(f'{endpoints}/auth?')
        [call] = events(logs, 'external_request')
        assert (call['log_level'], call['service'], call['status_code']) == ('info', 'keycloak', 200)
