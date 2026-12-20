from django.core.management.base import BaseCommand

from apps.segments.enums import Direction
from apps.segments.models import ChainUp
from apps.shared.audit import audit_bulk


def update_chainup_directions():
    # queryset update skips save(), and the signals the audit log is written from
    count = 0
    for direction in Direction:
        count += ChainUp.objects.filter(name__icontains=direction.label).update(direction=direction)
    audit_bulk('updated', ChainUp, count)


class Command(BaseCommand):
    help = 'Set chainup direction parsed from chainup name'

    def handle(self, *args, **options):
        update_chainup_directions()
