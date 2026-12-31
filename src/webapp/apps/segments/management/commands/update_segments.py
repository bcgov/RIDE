from django.core.management.base import BaseCommand
from django.utils.timezone import now

from apps.segments.models import Segment
from apps.shared.audit import audit_bulk


class Command(BaseCommand):
    def handle(self, *args, **options):
        # QuerySet.update() skips the signals the audit log is written from
        audit_bulk('updated', Segment, Segment.objects.all().update(latest=True, last_updated=now()))
