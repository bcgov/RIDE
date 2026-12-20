'''
gunicorn's settings, read from its working directory (/app/webapp).

Its own lines (worker starts, timeouts, crashes) go to stdout as JSON, like
Django's: see config/logging.py.  The access log stays off, since nginx and
Django's request_finished lines cover requests.
'''

import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from config.logging import build_logging, exit_on_failure, log_process_failures  # noqa: E402

# A start that fails is one JSON line (process_failed), not a traceback.
# gunicorn prints what goes wrong in this file itself, hence the second guard
log_process_failures()

with exit_on_failure():
    logconfig_dict = build_logging(os.environ.get('LOG_LEVEL', 'INFO'), os.environ.get('LOG_FORMAT', 'json'))
