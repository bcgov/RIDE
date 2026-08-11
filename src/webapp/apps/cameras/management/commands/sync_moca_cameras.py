"""
Run the MOCA camera sync on demand (same code the daily huey task runs).

    python manage.py sync_moca_cameras --dry-run   # log what would change, write nothing
    python manage.py sync_moca_cameras
"""
from django.core.management.base import BaseCommand

from apps.cameras.tasks import sync_moca_camera_data


class Command(BaseCommand):
    help = "Pull camera type, IP and MAC from MOCA and update cameras."

    def add_arguments(self, parser):
        parser.add_argument("--dry-run", action="store_true")

    def handle(self, *args, **options):
        stats = sync_moca_camera_data(dry_run=options["dry_run"])
        for key, value in stats.items():
            self.stdout.write(f"{key}: {value}")
