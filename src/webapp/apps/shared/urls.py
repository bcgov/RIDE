from django.urls import path

from apps.shared.views import report_client_error

urlpatterns = [
    path('client-errors', report_client_error),
]
