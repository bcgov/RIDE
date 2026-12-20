import os

from django.conf import settings
from django.contrib.staticfiles.handlers import StaticFilesHandler
from django.core.wsgi import get_wsgi_application

from config.logging import exit_on_failure

os.environ.setdefault('DJANGO_SETTINGS_MODULE', 'ride.settings')

# gunicorn would log the traceback, then print the error again as plain text.
# 3 is its status for a worker that can't boot: the master stops, as it does
# when the exception reaches it
with exit_on_failure(3):
    if settings.DEBUG:
        application = StaticFilesHandler(get_wsgi_application())
    else:
        application = get_wsgi_application()
