from unittest.mock import patch

from django.contrib.auth import get_user_model
from django.db import connection
from django.test import TestCase
from django.test.utils import CaptureQueriesContext

from apps.organizations.models import ServiceArea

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
