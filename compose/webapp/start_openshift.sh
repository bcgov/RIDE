#!/bin/bash

set -o errexit
set -o pipefail
set -o nounset

# One JSON line on stdout, in the shape of the app's (config/logging.py).
# For fixed text only: nothing is escaped
log() {
    printf '{"timestamp": "%s", "level": "%s", "event": "%s", "logger": "start", "category": "app", "component": "web"}\n' \
        "$(date -u +%Y-%m-%dT%H:%M:%S.%6NZ)" "$1" "$2"
}

# Whether the superuser is there already, as it is on every start but the
# first.  Asked first because createsuperuser fails when it is
superuser_exists() {
    DJANGO_SETTINGS_MODULE=config.settings python -c "
import os
import sys

import django

from config.logging import log_process_failures

log_process_failures()
django.setup()

from django.contrib.auth import get_user_model

users = get_user_model()._default_manager
try:
    users.get_by_natural_key(os.environ['DJANGO_SUPERUSER_USERNAME'])
except users.model.DoesNotExist:
    sys.exit(1)
"
}

# manage.py logs each command: command_started, then command_finished or
# command_failed with its exit code and the kind of error.  The commands
# themselves stay quiet; migrate's migrations are logged as migrations_applied
# They log to stderr, which leaves stdout to what a command prints; here both
# are the container's log, so the lines are sent to stdout with the rest
python manage.py migrate --verbosity 0 2>&1
python manage.py collectstatic --noinput --verbosity 0 2>&1

if superuser_exists; then
    log info superuser_exists
else
    # a failure is logged (command_failed) and doesn't stop the start
    python manage.py createsuperuser \
        --noinput \
        --verbosity 0 \
        --username $DJANGO_SUPERUSER_USERNAME \
        --email $DJANGO_SUPERUSER_EMAIL 2>&1 || true
fi

log info starting_service

export DJANGO_SETTINGS_MODULE=config.settings
export HOME=/tmp
# logs as JSON on stdout: gunicorn.conf.py
gunicorn -b 0.0.0.0:8000 config.wsgi --config gunicorn.conf.py
