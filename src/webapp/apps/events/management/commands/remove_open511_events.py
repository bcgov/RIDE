import requests
import structlog
from django.core.management.base import BaseCommand

from apps.events.enums import Status
from apps.shared import http
from config import settings

logger = structlog.get_logger(__name__)


class Command(BaseCommand):

    def add_arguments(self, parser):
        parser.add_argument('eids', nargs='+')

    def handle(self, *args, **options):

        def get_event_payload(eid):
            return {
                "id": eid,
                "updated": "2026-04-02T02:02:00",
                "status": Status.OPEN511_ARCHIVED.value,
                "last_update_userid": "RIDE_RAY_LOCAL",
                "last_publish_userid": "RIDE_RAY_LOCAL",
            }

        eids = options['eids']
        event_payload = {
            "events": [get_event_payload(eid) for eid in eids]
        }

        api_url = getattr(settings, "OPEN511_API_URL", "")
        api_key = getattr(settings, "OPEN511_API_KEY", "")
        headers = {
            "Content-Type": "application/json",
            "X-API-KEY": api_key,
        }

        response = http.call('open511', 'PATCH', requests.patch, api_url, json=event_payload, headers=headers)
        if response.status_code == 200:
            data = response.json()
            if 'success' in data and data['success']:
                return

            try:
                if 'event_validation_errors' in data:
                    errors = list(data['event_validation_errors'].values())[0]
                    for error in errors:
                        logger.warning('open511_removal_rejected', error=error)

            except Exception:
                logger.exception('open511_removal_response_unreadable')
