'''
The API's documentation page: Swagger UI showing the OpenAPI document
(openapi.py), where the original API had its help page.

Its files are served here, under /help, rather than from /static, so the page
also works through a gateway that only forwards the API's own paths.
'''
from pathlib import Path

import drf_spectacular_sidecar
from django.contrib.auth.decorators import login_not_required
from django.views.decorators.http import require_safe
from django.views.static import serve

from .constants import DOCUMENT_MAX_AGE

DOCS = Path(__file__).parent / 'docs'
# Only the package's files are used: it isn't in INSTALLED_APPS
SWAGGER_UI = Path(drf_spectacular_sidecar.__file__).parent / 'static' / 'drf_spectacular_sidecar' / 'swagger-ui-dist'

PAGE = DOCS / 'help.html'
ASSETS = {file.name: file for file in (
    DOCS / 'help.js',
    SWAGGER_UI / 'swagger-ui-bundle.js',
    SWAGGER_UI / 'swagger-ui.css',
    SWAGGER_UI / 'favicon-32x32.png',
)}


def respond(request, file):
    response = serve(request, file.name, document_root=file.parent)
    response['Cache-Control'] = f'public, max-age={DOCUMENT_MAX_AGE}'
    return response


@login_not_required
@require_safe
def page(request):
    return respond(request, PAGE)


@login_not_required
@require_safe
def asset(request, name):
    return respond(request, ASSETS[name])
