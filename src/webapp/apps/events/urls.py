from django.urls import path
from rest_framework import routers

from .views import (
    AvalancheEvents, Events, Pending, Notes, TrafficImpacts, RoadConditions, Conditions, ChainUps, Closures, timezone,
)

router = routers.SimpleRouter(trailing_slash=False)
router.register('events/pending', Pending, basename='pending')
router.register('events', Events)
router.register('rcs', RoadConditions, basename='rcs')
router.register('chainup-events', ChainUps, basename='chainup-events')
router.register('avalanche-events', AvalancheEvents, basename='avalanche-events')
router.register('notes', Notes)
router.register('traffic-impacts', TrafficImpacts)
router.register('conditions', Conditions)

urlpatterns = [
    path('events/closures', Closures.as_view()),
    path('timezone', timezone)
] + router.urls
