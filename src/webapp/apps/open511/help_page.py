'''
The API's documentation page: Swagger UI showing the OpenAPI document
(openapi.py), where the original API had its help page.

Its files are served here, under /help, rather than from /static, so the page
also works through a gateway that only forwards the API's own paths.
'''
import functools
from pathlib import Path

import drf_spectacular_sidecar
from django.contrib.auth.decorators import login_not_required
from django.http import HttpResponse
from django.views.decorators.http import require_safe

from .constants import DOCUMENT_MAX_AGE

DOCS = Path(__file__).parent / 'docs'
# Only the package's files are used: it isn't in INSTALLED_APPS
SWAGGER_UI = Path(drf_spectacular_sidecar.__file__).parent / 'static' / 'drf_spectacular_sidecar' / 'swagger-ui-dist'

PAGE = DOCS / 'help.html'
ASSETS = {
    'help.js': (DOCS / 'help.js', 'text/javascript'),
    'swagger-ui-bundle.js': (SWAGGER_UI / 'swagger-ui-bundle.js', 'text/javascript'),
    'swagger-ui.css': (SWAGGER_UI / 'swagger-ui.css', 'text/css'),
    'favicon-32x32.png': (SWAGGER_UI / 'favicon-32x32.png', 'image/png'),
}


@functools.cache
def contents(file):
    return file.read_bytes()


def respond(file, content_type):
    response = HttpResponse(contents(file), content_type=content_type)
    response['Cache-Control'] = f'public, max-age={DOCUMENT_MAX_AGE}'
    return response


@login_not_required
@require_safe
def page(request):
    return respond(PAGE, 'text/html; charset=utf-8')


@login_not_required
@require_safe
def asset(request, name):
    return respond(*ASSETS[name])
