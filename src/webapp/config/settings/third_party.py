import os
from pathlib import Path

import environ

# Base dir and env
BASE_DIR = Path(__file__).resolve().parents[4]
SRC_DIR = Path(__file__).resolve().parents[3]
APP_DIR = Path(__file__).resolve().parents[2]
env = environ.Env()
environ.Env.read_env(BASE_DIR / '.env', overwrite=True)

# Allauth
KEYCLOAK_CLIENT_ID = env('KEYCLOAK_CLIENT_ID')
KEYCLOAK_SECRET = env('KEYCLOAK_SECRET')
KEYCLOAK_URL = env('KEYCLOAK_URL')

ACCOUNT_EMAIL_VERIFICATION = 'none'
ACCOUNT_PREVENT_ENUMERATION = 'strict'
SOCIALACCOUNT_LOGIN_ON_GET = False
SOCIALACCOUNT_EMAIL_VERIFICATION = False
SOCIALACCOUNT_AUTO_SIGNUP = True
SOCIALACCOUNT_EMAIL_AUTHENTICATION_AUTO_CONNECT = False
SOCIALACCOUNT_EMAIL_AUTHENTICATION = False
SOCIALACCOUNT_STORE_TOKENS = True

# need our own adapter to override various redirect url methods following
# login or logout
SOCIALACCOUNT_ADAPTER = 'config.adapter.RideSocialAdapter'
ACCOUNT_ADAPTER = 'config.adapter.RideAdapter'

SOCIALACCOUNT_PROVIDERS = {
    'openid_connect': {
        'APPS': [
            {
                'provider_id': 'bceid',
                'name': 'BCeID via Keycloak',
                'client_id': KEYCLOAK_CLIENT_ID,
                'secret': KEYCLOAK_SECRET,
                'settings': {
                    'server_url': KEYCLOAK_URL,
                    'auth_params': {
                        'kc_idp_hint': 'bceidboth',
                    },
                },
            },
            {
                'provider_id': 'idir',
                'name': 'Azure IDIR via Keycloak',
                'client_id': KEYCLOAK_CLIENT_ID,
                'secret': KEYCLOAK_SECRET,
                'settings': {
                    'server_url': KEYCLOAK_URL,
                    'auth_params': {
                        'kc_idp_hint': 'azureidir',
                    },
                },
            },
        ],
        'EMAIL_AUTHENTICATION_AUTO_CONNECT': False,
        'EMAIL_AUTHENTICATION': False,
        'STORE_TOKENS': True,
        'VERIFIED_EMAIL': True,
    },
}

# On windows, GDAL and GEOS require explicit paths to the dlls
if os.name == 'nt':
    GEOS_LIBRARY_PATH = env('GEOS_LIBRARY_PATH')
    GDAL_LIBRARY_PATH = env('GDAL_LIBRARY_PATH')
    PROJ_LIB = env('PROJ_LIB')


# Django Rest Framework
REST_FRAMEWORK = {
    'DEFAULT_AUTHENTICATION_CLASSES': [
        'rest_framework.authentication.SessionAuthentication',
    ],
    # DBC22-8073: users in an organization, unless a view says otherwise
    'DEFAULT_PERMISSION_CLASSES': [
        'apps.users.permissions.IsVerifiedUser',
    ],
}

ROUTE_PLANNER_API_URL = env('ROUTE_PLANNER_API_URL', default='')
ROUTE_PLANNER_API_KEY = env('ROUTE_PLANNER_API_KEY', default='')
OPEN511_API_URL = env('OPEN511_API_URL', default='')
OPEN511_API_KEY = env('OPEN511_API_KEY', default='')
DISABLE_OPEN511_SYNC = env.bool('DISABLE_OPEN511_SYNC', default=False)
# Where consumers reach RIDE's own Open511 API (apps.open511), e.g.
# https://gateway.example or https://gateway.example/open511, when that differs
# from /api/open511 on the host each request arrives with. Links in responses
# are built from it, so they are the same however a request reached RIDE.
OPEN511_PUBLIC_URL = env('OPEN511_PUBLIC_URL', default='')
GBA_URL = env('GBA_URL', default='')
GBA_API_KEY = env('GBA_API_KEY', default='')

# DBC22-7326: kill switch for event notification emails
DISABLE_EVENT_NOTIFICATIONS = env.bool('DISABLE_EVENT_NOTIFICATIONS', default=False)

HUEY = {
    "connection": {
        "host": env("REDIS_HOST"),
        "port": env("REDIS_PORT"),
    },
    "immediate": False,
    "consumer": {
        "flush_locks": True,
        "workers": 4,
        "worker_type": "thread",
    }
}

TASKS_BACKEND = env('TASKS_BACKEND', default='huey.contrib.djhuey.tasks_backend.HueyBackend')
TASKS = {
    'default': {
        'BACKEND': TASKS_BACKEND,
    },
}
