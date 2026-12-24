from django.core.management.base import BaseCommand

from apps.organizations.models import ServiceArea
from apps.shared.audit import audit_bulk


class Command(BaseCommand):
    help = 'Fix area names that do not match Open511'

    def handle(self, *args, **options):
        # QuerySet.update() skips the signals the audit log is written from
        count = ServiceArea.objects.filter(name='Bulkley-Stikine').update(name='Bulkley Stikine')
        audit_bulk('updated', ServiceArea, count)
