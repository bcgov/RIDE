from django.urls import path
from rest_framework import routers

from apps.segments.views import AvalancheAreaAPIView, SegmentAPIView, RouteAPIView, ChainUpAPIView, ITNAPIView

router = routers.SimpleRouter(trailing_slash=False)
router.register('segments', SegmentAPIView, basename='segments')
router.register('chainups', ChainUpAPIView, basename='chainups')
router.register('routes', RouteAPIView, basename='routes')
router.register('avalanche-areas', AvalancheAreaAPIView, basename='avalanche-areas')

urlpatterns = router.urls + [
    path('itn', ITNAPIView.as_view(), name='itn'),
]
