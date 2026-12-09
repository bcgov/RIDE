from django.urls import path, re_path

from .views import Areas, Discovery, EventDetail, Events, Jurisdiction, JurisdictionGeography, NotFound

# Mounted at /api/open511/ (see config/urls.py and constants.BASE_PATH)
urlpatterns = [
    path('', Discovery.as_view(), name='discovery'),
    path('events', Events.as_view(), name='events'),
    path('events/<str:jurisdiction>/<str:id>', EventDetail.as_view(), name='event'),
    path('areas', Areas.as_view(), name='areas'),
    path('jurisdiction', Jurisdiction.as_view(), name='jurisdiction'),
    path('jurisdictiongeography', JurisdictionGeography.as_view(), name='jurisdictiongeography'),
    re_path(r'^.+$', NotFound.as_view()),
]
