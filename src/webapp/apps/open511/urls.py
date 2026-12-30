import re

from django.urls import path, re_path

from . import help_page
from .views import Areas, Discovery, EventDetail, Events, Jurisdiction, JurisdictionGeography, NotFound, OpenAPI

# Mounted at /api/open511/ (see config/urls.py and constants.BASE_PATH)
urlpatterns = [
    path('', Discovery.as_view(), name='discovery'),
    path('events', Events.as_view(), name='events'),
    path('events/<str:jurisdiction>/<str:id>', EventDetail.as_view(), name='event'),
    path('areas', Areas.as_view(), name='areas'),
    path('jurisdiction', Jurisdiction.as_view(), name='jurisdiction'),
    path('jurisdictiongeography', JurisdictionGeography.as_view(), name='jurisdictiongeography'),
    path('openapi.json', OpenAPI.as_view(), name='openapi'),
    path('help', help_page.page, name='help'),
    re_path(rf'^help/(?P<name>{"|".join(map(re.escape, help_page.ASSETS))})$', help_page.asset),
    re_path(r'^.+$', NotFound.as_view()),
]
