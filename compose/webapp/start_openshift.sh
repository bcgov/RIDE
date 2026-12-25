#!/bin/bash

set -o errexit
set -o pipefail
set -o nounset

echo 'migrating'
python manage.py migrate

echo 'collecting static files'
python manage.py collectstatic --noinput

echo 'migration done; creating superuser'
python manage.py createsuperuser \
    --noinput \
    --username $DJANGO_SUPERUSER_USERNAME \
    --email $DJANGO_SUPERUSER_EMAIL || true 2> /dev/null

echo 'creating superuser done; starting service'

export DJANGO_SETTINGS_MODULE=config.settings
export HOME=/tmp

# DBC22-8102: threads let one slow response (boundaries are megabytes) be
# served alongside the others instead of ahead of them.  One process, as
# /metrics reports only the process that answers it.
gunicorn -b 0.0.0.0:8000 config.wsgi \
    --threads "${GUNICORN_THREADS:-4}" \
    --log-file=- \
    --error-logfile=-
