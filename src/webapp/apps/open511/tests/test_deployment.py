'''
Behaviour that matters behind the API gateway and the caches in front of it:
where links point, caching headers and cookies.
'''
import re
from unittest.mock import patch

from django.core.exceptions import ImproperlyConfigured
from django.http import QueryDict
from django.test import TestCase, override_settings

from apps.open511.constants import public_url
from apps.open511.filters import filter_events, page
from apps.open511.views import published_events

from .helpers import make_event

EVENTS_URL = '/api/open511/events'


@patch('config.settings.django.SHOW_DEBUG_TOOLBAR', False)
class TestPublicUrl(TestCase):
    def setUp(self):
        self.events = [make_event() for _ in range(3)]

    def test_default(self):
        ''' Without OPEN511_PUBLIC_URL, links use the request's host and RIDE's path '''
        data = self.client.get(EVENTS_URL, {'limit': 1}).json()
        self.assertEqual(data['events'][0]['url'], f'http://testserver/api/open511/events/drivebc.ca/{self.events[0].id}')
        self.assertEqual(data['pagination']['next_url'], '/api/open511/events?offset=1&limit=1')

    @override_settings(OPEN511_PUBLIC_URL='https://gateway.example')
    def test_gateway_root(self):
        ''' Published at a gateway's root, as the original API was '''
        # Whichever host the request reached RIDE on
        for host in ('testserver', 'localhost'):
            response = self.client.get(EVENTS_URL, {'limit': 1}, HTTP_HOST=host)
            data = response.json()
            event = data['events'][0]
            self.assertEqual(event['url'], f'https://gateway.example/events/drivebc.ca/{self.events[0].id}')
            self.assertEqual(event['jurisdiction_url'], 'https://gateway.example/jurisdiction')
            self.assertEqual(data['pagination']['next_url'], '/events?offset=1&limit=1')
            self.assertEqual(data['meta']['url'], '/events')

        xml = self.client.get(EVENTS_URL, {'format': 'xml', 'limit': 1}).content.decode()
        self.assertIn('xml:base="https://gateway.example"', xml)
        self.assertIn('<link rel="self" href="/events"/>', xml)

        discovery = self.client.get('/api/open511/').json()
        self.assertEqual(discovery['meta']['url'], '/')
        self.assertEqual([s['url'] for s in discovery['services']], ['/events', '/areas'])

        detail = self.client.get(f'{EVENTS_URL}/drivebc.ca/{self.events[0].id}').json()
        self.assertEqual(detail['meta'], {'url': f'/events/drivebc.ca/{self.events[0].id}', 'up_url': '/events', 'version': 'v1'})

        response = self.client.get('/api/open511/nowhere')
        self.assertEqual(response.json()['error'], "Resource not found: '/nowhere'")
        response = self.client.get('/api/open511//nowhere')
        self.assertEqual(response.json()['error'], "Resource not found: '//nowhere'")

    def test_not_found_path_as_requested(self):
        response = self.client.get('/api/open511//nowhere')
        self.assertEqual(response.json()['error'], "Resource not found: '/api/open511//nowhere'")

    def test_malformed_setting(self):
        ''' A URL without a scheme or host is refused rather than breaking every link '''
        from django.apps import apps

        for value in (
            'gateway.example', 'gateway.example/open511', '/open511', '//gateway.example', 'ftp://gateway.example',
            'https://gateway.example:abc', 'https://gateway.example/?key=1', 'https://gateway.example/#top',
            'https://user:secret@gateway.example', 'https://@gateway.example', 'https://gateway.example:0',
            'https://gateway.example:', 'https://[::1', 'https://gate way.example',
            'https://gateway.example/open 511', 'https://gateway.example/a\tb',
        ):
            with self.subTest(value), override_settings(OPEN511_PUBLIC_URL=value):
                with self.assertRaises(ImproperlyConfigured):
                    public_url()
                # Checked when RIDE starts
                with self.assertRaises(ImproperlyConfigured):
                    apps.get_app_config('open511').ready()

        with override_settings(OPEN511_PUBLIC_URL='https://gateway.example:8443/open511'):
            self.assertEqual(public_url(), ('https://gateway.example:8443', '/open511'))
        # Whitespace around the value, as an env file may leave, is ignored
        with override_settings(OPEN511_PUBLIC_URL=' https://gateway.example/open511 \n'):
            self.assertEqual(public_url(), ('https://gateway.example', '/open511'))
        with override_settings(OPEN511_PUBLIC_URL=' '):
            self.assertEqual(public_url(), (None, '/api/open511'))

    @override_settings(OPEN511_PUBLIC_URL='https://gateway.example/open511/')
    def test_gateway_path(self):
        data = self.client.get(EVENTS_URL, {'limit': 1}).json()
        self.assertEqual(data['events'][0]['url'], f'https://gateway.example/open511/events/drivebc.ca/{self.events[0].id}')
        self.assertEqual(data['pagination']['next_url'], '/open511/events?offset=1&limit=1')

        xml = self.client.get(EVENTS_URL, {'format': 'xml', 'limit': 1}).content.decode()
        self.assertIn('xml:base="https://gateway.example/open511"', xml)


@patch('config.settings.django.SHOW_DEBUG_TOOLBAR', False)
class TestCacheHeaders(TestCase):
    def test_cache_control(self):
        event = make_event()
        cases = [
            (EVENTS_URL, 200, 'public, max-age=30'),
            (f'{EVENTS_URL}/drivebc.ca/{event.id}', 200, 'public, max-age=30'),
            ('/api/open511/areas', 200, 'public, max-age=3600'),
            ('/api/open511/jurisdiction', 200, 'public, max-age=3600'),
            (f'{EVENTS_URL}?severity=BAD', 400, 'public, max-age=30'),
            (f'{EVENTS_URL}/drivebc.ca/RIDE-1', 404, 'public, max-age=30'),
        ]
        for url, status, cache_control in cases:
            response = self.client.get(url)
            self.assertEqual(response.status_code, status, url)
            self.assertEqual(response['Cache-Control'], cache_control, url)
            # JSON and XML share URLs: caches must keep them apart
            self.assertIn('Accept', re.split(r',\s*', response['Vary']), url)

    def test_preflight_whatever_the_format(self):
        ''' Browsers need a preflight to succeed; any format error comes with the request itself '''
        for url in (f'{EVENTS_URL}?format=nope', '/api/open511/areas?format=kml', f'{EVENTS_URL}?format=csv'):
            response = self.client.options(
                url, HTTP_ORIGIN='https://example.com', HTTP_ACCESS_CONTROL_REQUEST_METHOD='GET',
                HTTP_ACCESS_CONTROL_REQUEST_HEADERS='x-requested-with',
            )
            self.assertEqual(response.status_code, 200, url)
            self.assertEqual(response['Access-Control-Allow-Origin'], '*', url)

    def test_preflight_not_shared(self):
        response = self.client.options(
            EVENTS_URL,
            HTTP_ORIGIN='https://example.com',
            HTTP_ACCESS_CONTROL_REQUEST_METHOD='GET',
            HTTP_ACCESS_CONTROL_REQUEST_HEADERS='x-requested-with',
        )
        self.assertEqual(response['Cache-Control'], 'no-store')
        self.assertIn('Access-Control-Request-Headers', response['Vary'])

    def test_no_cookies(self):
        ''' Nothing depends on cookies, so caches needn't keep a copy per cookie '''
        for cookies in (
            {'sessionid': 'stale0123456789abcdefghijklmnopqr'},
            # Malformed: Django would reset or delete these
            {'sessionid': 'short'},
            {'csrftoken': 'not-a-token'},
        ):
            self.client.cookies.clear()
            for name, value in cookies.items():
                self.client.cookies[name] = value
            for url in (EVENTS_URL, '/api/open511/areas', f'{EVENTS_URL}?severity=BAD'):
                response = self.client.get(url)
                self.assertNotIn('Cookie', re.split(r',\s*', response.get('Vary', '')), (url, cookies))
                self.assertEqual(dict(response.cookies), {}, (url, cookies))
                self.assertTrue(response['Cache-Control'].startswith('public'), (url, cookies))

    def test_cookie_set_anyway_is_private(self):
        from django.http import HttpResponse
        from django.test import RequestFactory

        from apps.open511.middleware import IgnoreCookiesMiddleware

        def view(request):
            response = HttpResponse()
            response['Cache-Control'] = 'public, max-age=30'
            response.set_cookie('something', 'x')
            return response

        response = IgnoreCookiesMiddleware(view)(RequestFactory().get(EVENTS_URL))
        self.assertEqual(response['Cache-Control'], 'private, no-store')

        # Other paths are left alone
        response = IgnoreCookiesMiddleware(view)(RequestFactory().get('/api/events/'))
        self.assertEqual(response['Cache-Control'], 'public, max-age=30')

    def test_login_still_required_elsewhere(self):
        ''' Views without the exemption still send anonymous users to log in '''
        from django.contrib.auth.models import AnonymousUser
        from django.test import RequestFactory

        from apps.shared.middleware import LoginRequiredMiddleware

        request = RequestFactory().get('/private')
        request.user = AnonymousUser()
        middleware = LoginRequiredMiddleware(lambda r: None)

        def private_view(request):
            return None

        response = middleware.process_view(request, private_view, (), {})
        self.assertEqual(response.status_code, 302)

        private_view.login_required = False
        self.assertIsNone(middleware.process_view(request, private_view, (), {}))

    def test_metrics_stay_public(self):
        ''' Prometheus scrapes /metrics without logging in '''
        response = self.client.get('/metrics')
        self.assertEqual(response.status_code, 200)
        self.assertContains(response, 'django_http_requests')


@patch('config.settings.django.SHOW_DEBUG_TOOLBAR', False)
class TestUnusualRequests(TestCase):
    def test_nul_in_event_id(self):
        response = self.client.get(f'{EVENTS_URL}/drivebc.ca/RIDE%00-1')
        self.assertEqual(response.status_code, 404)
        self.assertEqual(response.json()['error_code'], 1008)


class TestPage(TestCase):
    def test_event_approved_while_paging(self):
        '''
        An event approved again between finding a page's events and loading
        them is served as its new version, not dropped
        '''
        events = [make_event() for _ in range(3)]
        queryset = published_events().order_by('created', 'id')

        class ApprovedMeanwhile:
            def filter(self, **lookups):
                make_event(id=events[1].id, severity='Major')
                return published_events().filter(**lookups)

        page_events, has_next = page(queryset, ApprovedMeanwhile(), 0, 2)
        self.assertEqual([e.id for e in page_events], [events[0].id, events[1].id])
        self.assertEqual(page_events[1].severity, 'Major')
        self.assertTrue(has_next)

    def test_event_no_longer_matching(self):
        ''' One that no longer matches the list's filters is left out '''
        events = [make_event() for _ in range(3)]
        filtered = filter_events(published_events(), QueryDict(''))

        class ArchivedMeanwhile:
            def filter(self, **lookups):
                make_event(id=events[1].id, status='Inactive')
                return filtered.filter(**lookups)

        page_events, has_next = page(filtered.order_by('created', 'id'), ArchivedMeanwhile(), 0, 2)
        self.assertEqual([e.id for e in page_events], [events[0].id])
        self.assertTrue(has_next)
