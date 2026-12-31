from django.apps import AppConfig


class Open511Config(AppConfig):
    default_auto_field = 'django.db.models.BigAutoField'
    name = 'apps.open511'

    def ready(self):
        # Fail at startup, rather than on the first request, if
        # OPEN511_PUBLIC_URL is malformed
        from .constants import public_url
        public_url()
