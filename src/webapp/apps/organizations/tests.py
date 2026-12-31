from unittest.mock import patch

from django.contrib.auth import get_user_model
from django.db import connection
from django.test import TestCase
from django.test.utils import CaptureQueriesContext

from rest_framework.renderers import JSONRenderer

from apps.organizations.models import ServiceArea
from apps.organizations.serializers import ServiceAreaBoundariesSerializer
from apps.organizations.views import kept_boundaries

BOUNDARY_COLUMN = '"organizations_servicearea"."geometry"'


# local .env may enable toolbar; it renders even on json and needs djdt urls
@patch('config.settings.django.SHOW_DEBUG_TOOLBAR', False)
class TestAreaLists(TestCase):
    ''' DBC22-8066: area lists don't load the boundaries they don't send '''

    def setUp(self):
        self.client.force_login(get_user_model().objects.create_superuser(username='admin', password='pw'))

    def get(self, url):
        with CaptureQueriesContext(connection) as queries:
            response = self.client.get(url)

        assert response.status_code == 200, response.content
        loads_boundaries = any(BOUNDARY_COLUMN in query['sql'] for query in queries)
        return response.json(), loads_boundaries

    def test_lists_without_boundaries(self):
        # areas and districts are loaded by the migrations' fixture
        areas, loads_boundaries = self.get('/api/service_areas')
        assert not loads_boundaries
        assert 'geometry' not in areas[0]
        parents = dict(ServiceArea.objects.exclude(parent=None).values_list('id', 'parent_id'))
        assert {area['id']: area['parent'] for area in areas} == parents

        districts, loads_boundaries = self.get('/api/districts')
        assert not loads_boundaries
        assert 'geometry' not in districts[0]
        assert {district['id'] for district in districts} == set(parents.values())

    def test_one_without_boundary(self):
        area_id = ServiceArea.objects.exclude(parent=None).first().id
        area, loads_boundaries = self.get(f'/api/service_areas/{area_id}')
        assert not loads_boundaries
        assert area['id'] == area_id

    def test_boundaries_still_sent(self):
        for url in ['/api/service_areas/boundaries', '/api/districts/boundaries']:
            areas, loads_boundaries = self.get(url)
            assert loads_boundaries, url
            assert all(area['geometry'] for area in areas), url

        area_id = ServiceArea.objects.exclude(parent=None).first().id
        area, _ = self.get(f'/api/service_areas/{area_id}/boundary')
        assert area['geometry']


@patch('config.settings.django.SHOW_DEBUG_TOOLBAR', False)
class TestKeptBoundaries(TestCase):
    ''' DBC22-8102: boundaries JSON is built once and kept until an area changes '''

    URLS = ['/api/service_areas/boundaries', '/api/districts/boundaries']

    def setUp(self):
        kept_boundaries.clear()
        self.client.force_login(get_user_model().objects.create_superuser(username='admin', password='pw'))

    def get(self, url, **headers):
        ''' the response, and whether the boundaries were loaded to build it '''

        with CaptureQueriesContext(connection) as queries:
            response = self.client.get(url, **headers)

        assert response.status_code == 200, response.content
        # the fingerprint reads a digest of the column, not the column
        built = any(BOUNDARY_COLUMN in query['sql'] and 'MD5(' not in query['sql'] for query in queries)
        return response, built

    def test_built_once(self):
        for url in self.URLS:
            first, built = self.get(url)
            assert built, url
            assert first['Content-Type'] == 'application/json', url

            again, built = self.get(url)
            assert not built, url
            assert again.content == first.content, url
            assert again['Content-Type'] == 'application/json', url

    def test_same_as_serializer(self):
        areas = ServiceAreaBoundariesSerializer(
            ServiceArea.objects.exclude(parent=None).order_by('sortingOrder'), many=True).data
        districts = ServiceAreaBoundariesSerializer(
            ServiceArea.objects.filter(parent=None).order_by('sortingOrder'), many=True).data

        for _ in range(2):  # built, then kept
            assert self.get(self.URLS[0])[0].content == JSONRenderer().render(areas)
            assert self.get(self.URLS[1])[0].content == JSONRenderer().render(districts)

    def test_rebuilt_when_an_area_changes(self):
        url = self.URLS[0]
        area = ServiceArea.objects.exclude(parent=None).exclude(geometry=None).first()
        other = ServiceArea.objects.exclude(parent=None).exclude(geometry=None).exclude(id=area.id).first()
        before = {a['id']: a for a in self.get(url)[0].json()}

        # update() skips save(), as a management command or raw SQL might
        ServiceArea.objects.filter(id=area.id).update(name='Renamed')
        response, built = self.get(url)
        assert built
        assert {a['id']: a['name'] for a in response.json()}[area.id] == 'Renamed'

        ServiceArea.objects.filter(id=area.id).update(geometry=other.geometry)
        response, built = self.get(url)
        assert built
        after = {a['id']: a for a in response.json()}
        assert after[area.id]['geometry'] == before[other.id]['geometry']
        assert after[area.id]['geometry'] != before[area.id]['geometry']

        assert not self.get(url)[1]

    def test_lists_kept_apart(self):
        areas = self.get(self.URLS[0])[0].json()
        districts = self.get(self.URLS[1])[0].json()
        assert all(area['parent'] for area in areas)
        assert not any(district['parent'] for district in districts)

        # changing a district leaves the kept service areas alone
        ServiceArea.objects.filter(parent=None).update(name='Renamed')
        assert not self.get(self.URLS[0])[1]
        assert self.get(self.URLS[1])[1]

    def test_browsable_api_not_kept(self):
        response, built = self.get(self.URLS[1], HTTP_ACCEPT='text/html')
        assert built
        assert response['Content-Type'].startswith('text/html')
        assert kept_boundaries == {}

    def test_needs_an_organization(self):
        self.get(self.URLS[0])  # kept
        self.client.logout()
        assert self.client.get(self.URLS[0]).status_code == 403
        self.client.force_login(get_user_model().objects.create_user(username='new', email='new@example.com'))
        assert self.client.get(self.URLS[0]).status_code == 403
