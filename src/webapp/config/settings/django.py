import logging
import os
import sys
from pathlib import Path
import environ

from corsheaders.defaults import default_headers

from config.logging import build_logging, configure_structlog

# Base dir and env
BASE_DIR = Path(__file__).resolve().parents[4]
SRC_DIR = Path(__file__).resolve().parents[3]
APP_DIR = Path(__file__).resolve().parents[2]
env = environ.Env()
environ.Env.read_env(BASE_DIR / '.env', overwrite=True)

SECRET_KEY = env('SECRET_KEY')
DEBUG = env('DEBUG') == 'True'

# Paths and urls
APPEND_SLASH = False
ROOT_URLCONF = 'config.urls'
STATIC_URL = '/static/'
STATIC_ROOT = os.path.join(SRC_DIR, 'static')
MEDIA_URL = '/media/'
MEDIA_ROOT = os.path.join(SRC_DIR, 'media')
FRONTEND_BASE_URL = env('FRONTEND_BASE_URL', default='http://localhost:5173/')

# Security
ALLOWED_HOSTS = env.list('DJANGO_ALLOWED_HOSTS')
# Allow the pod IP to be an allowed host so that Sysdig prometheus scraping works
pod_ip = os.getenv('POD_IP')
if pod_ip:
    ALLOWED_HOSTS.append(pod_ip)
CORS_ORIGIN_WHITELIST = env.list('DJANGO_CORS_ORIGIN_WHITELIST')
CSRF_TRUSTED_ORIGINS = env.list('DJANGO_CORS_ORIGIN_WHITELIST')
CORS_ALLOW_HEADERS = default_headers + ('contenttype', 'x-correlation-id', 'x-background')
CORS_ALLOW_CREDENTIALS = True
CSRF_COOKIE_SECURE = env.bool('DJANGO_CSRF_COOKIE_SECURE')
SECURE_SSL_REDIRECT = env.bool('DJANGO_SECURE_SSL_REDIRECT')
SESSION_COOKIE_SECURE = env.bool('DJANGO_SESSION_COOKIE_SECURE')
SECURE_PROXY_SSL_HEADER = ('HTTP_X_FORWARDED_PROTO', 'https')
SESSION_COOKIE_AGE = 43200  # 12 hours, in seconds

LOGIN_REDIRECT_URL = FRONTEND_BASE_URL
LOGIN_URL = FRONTEND_BASE_URL

AUTHENTICATION_BACKENDS = [
    # Needed to login by username in Django admin, regardless of `allauth`
    'django.contrib.auth.backends.ModelBackend',

    # `allauth` specific authentication methods, such as login by email
    'allauth.account.auth_backends.AuthenticationBackend',
]

# Application definition

INSTALLED_APPS = [
    'django_prometheus',
    'django.contrib.auth',
    'django.contrib.contenttypes',
    'django.contrib.gis',
    'django.contrib.postgres',
    'django.contrib.sessions',
    'django.contrib.messages',
    'django.contrib.staticfiles',

    "allauth",
    "allauth.account",
    'allauth.socialaccount',
    "allauth.socialaccount.providers.openid_connect",
    "allauth.usersessions",

    'rest_framework',
    'rest_framework_gis',

    'debug_toolbar',

    'django_structlog',

    # DBC22-7326: log sent emails, as DBC does
    'email_log',

    'apps.ride',
    'apps.events',
    'apps.lki',
    'apps.users',
    'apps.organizations',
    'apps.segments',
    'apps.shared',

    # django.contrib.admin, with its changes in the audit log
    'apps.shared.admin_apps.RideAdminConfig',
]

if env.bool('RUNNING_HUEY', default=False):
    INSTALLED_APPS.append('huey.contrib.djhuey')

MIDDLEWARE = [
    'django_prometheus.middleware.PrometheusBeforeMiddleware',
    # binds request_id and ip before anything can refuse or fail the request.
    # Second, not first: Prometheus has to be first to time the whole request,
    # and it logs nothing
    'apps.shared.middleware.RequestContextMiddleware',
    'django.middleware.security.SecurityMiddleware',
    "whitenoise.middleware.WhiteNoiseMiddleware",
    "corsheaders.middleware.CorsMiddleware",
    'django.contrib.sessions.middleware.SessionMiddleware',
    'django.middleware.common.CommonMiddleware',
    'django.middleware.csrf.CsrfViewMiddleware',
    'django.contrib.auth.middleware.AuthenticationMiddleware',
    # django-structlog's RequestMiddleware: binds user_id for every log line of
    # the request and logs request_finished; after AuthenticationMiddleware
    # for the user
    'apps.shared.middleware.RequestLogMiddleware',
    'django.contrib.messages.middleware.MessageMiddleware',
    'django.middleware.clickjacking.XFrameOptionsMiddleware',
    'debug_toolbar.middleware.DebugToolbarMiddleware',
    'allauth.account.middleware.AccountMiddleware',
    'django.contrib.auth.middleware.LoginRequiredMiddleware',
    'django_prometheus.middleware.PrometheusAfterMiddleware',
]

TEMPLATES = [
    {
        'BACKEND': 'django.template.backends.django.DjangoTemplates',
        'DIRS': [APP_DIR / 'templates'],
        'APP_DIRS': True,
        'OPTIONS': {
            'context_processors': [
                'django.template.context_processors.debug',
                'django.template.context_processors.request',
                'django.contrib.auth.context_processors.auth',
                'django.contrib.messages.context_processors.messages',
            ],
        },
    },
]

WSGI_APPLICATION = 'config.wsgi.application'


DATABASES = {
    'default': {
        'ENGINE': 'django.contrib.gis.db.backends.postgis',
        'NAME': env('DB_NAME'),
        'USER': env('DB_USER'),
        'PASSWORD': env('DB_PASSWORD'),
        'HOST': env('DB_HOST'),
        'PORT': env.int('DB_PORT'),
    }
}

STORAGES = {
    "staticfiles": {
        "BACKEND": "whitenoise.storage.CompressedStaticFilesStorage",
    }
}


LANGUAGE_CODE = 'en-us'

TIME_ZONE = 'UTC'
USE_I18N = False
USE_TZ = True


DEFAULT_AUTO_FIELD = 'django.db.models.BigAutoField'


# Django Debug Toolbar settings
INTERNAL_IPS = [
    '127.0.0.1',
]

SHOW_DEBUG_TOOLBAR = env('SHOW_DEBUG_TOOLBAR', default=False)
DEBUG_TOOLBAR_CONFIG = {
    'SHOW_TOOLBAR_CALLBACK': lambda request: SHOW_DEBUG_TOOLBAR,
    'IS_RUNNING_TESTS': False
}

# Auth
AUTH_USER_MODEL = "users.RIDEUser"
AUTH_PASSWORD_VALIDATORS = [
    {"NAME": f"django.contrib.auth.password_validation.{name}"}
    for name in [
        "UserAttributeSimilarityValidator",
        "MinimumLengthValidator",
        "CommonPasswordValidator",
        "NumericPasswordValidator",
    ]
]

AUTHENTICATION_BACKENDS = [
    "django.contrib.auth.backends.ModelBackend",

    # `allauth` specific authentication methods, such as login by email
    'allauth.account.auth_backends.AuthenticationBackend',
]

LOGIN_REDIRECT_URL = FRONTEND_BASE_URL
IDIR_LOGIN_PATH = 'accounts/oidc/idir/login/?process=login&next=%2Fdrivebc-admin%2F&auth_params=kc_idp_hint=azureidir'
LOGIN_URL = (('http://localhost:8000/' if 'localhost' in FRONTEND_BASE_URL else FRONTEND_BASE_URL) + IDIR_LOGIN_PATH)

EMAIL_BACKEND = env('DJANGO_EMAIL_BACKEND')
EMAIL_HOST = env('DJANGO_EMAIL_HOST')
EMAIL_PORT = env('DJANGO_EMAIL_PORT')
EMAIL_TIMEOUT = env.int('DJANGO_EMAIL_TIMEOUT', default=30)  # DBC22-7326: so an SMTP outage can't stall tasks
DEFAULT_FROM_EMAIL = 'DoNotReply_RIDE@gov.bc.ca'


# Logging: JSON lines on stdout (config/logging.py, README.md Logging)
TESTING = sys.argv[1:2] == ['test']
# tests assert logs instead; .env.example's empty LOG_LEVEL= means the default
LOG_LEVEL = env('LOG_LEVEL', default='') or ('CRITICAL' if TESTING else 'INFO')
LOG_FORMAT = env('LOG_FORMAT', default='json')  # or console, for reading locally
LOG_SQL = env.bool('LOG_SQL', default=False)  # queries with their values, for local use
LOGGING = build_logging(LOG_LEVEL, LOG_FORMAT, sql=LOG_SQL)
configure_structlog()

# nginx sets X-Request-ID for every request (compose/frontend/default.conf), so
# its access log lines and Django's share the id.  RequestContextMiddleware
# replaces one that doesn't look like an id before django-structlog reads it.
# X-Correlation-ID comes from the browser, so apps.shared.request_logging
# checks it before binding it
DJANGO_STRUCTLOG_TRUST_UPSTREAM_REQUEST_ID = True
# request_finished has the same fields and more
DJANGO_STRUCTLOG_REQUEST_STARTED_LOG_LEVEL = logging.DEBUG
