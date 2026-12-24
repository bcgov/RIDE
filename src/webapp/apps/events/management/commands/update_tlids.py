import structlog
from django.core.management.base import BaseCommand

from apps.events.models import Event

logger = structlog.get_logger(__name__)


class Command(BaseCommand):
    def handle(self, *args, **options):
        for event in Event.current.filter(impacts__contains=[{"closed": True}]):
            try:
                event._update_tlids()
            except Exception:
                logger.exception('tlid_update_failed', event_id=event.id, version=event.version)
