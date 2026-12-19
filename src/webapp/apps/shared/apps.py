from django.apps import AppConfig


class SharedConfig(AppConfig):
    name = 'apps.shared'

    def ready(self):
        # connects the logging receivers
        from . import request_logging  # noqa: F401
