from django.urls import path

from apps.shared.views import report_client_error, report_external_calls

urlpatterns = [
    path('client-errors', report_client_error),
    path('external-calls', report_external_calls),
]
