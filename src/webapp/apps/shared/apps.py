from django.apps import AppConfig
from django.db.models.signals import post_migrate


class SharedConfig(AppConfig):
    name = 'apps.shared'

    def ready(self):
        # connects the logging receivers
        from . import audit, request_logging  # noqa: F401
        from .migration_logging import log_migrations
        audit.connect()
        # the signal is sent once for every app: this one's is the line
        post_migrate.connect(log_migrations, sender=self)
