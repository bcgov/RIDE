'''
Logging for RIDE: one JSON object per line on stdout, which OpenShift collects
and forwards to the SIEM.

structlog loggers (`structlog.get_logger(__name__)`) and plain `logging` calls,
including Django's, allauth's, Huey's and gunicorn's, all come out in the same
shape and carry the context bound for the request or task (request_id,
user_id, task_id and so on).

This module imports nothing from Django, so gunicorn's config can use it before
Django is set up.  README.md (Logging) describes the fields.
'''

import json
import os
import re

import structlog

# Keys never written to the logs, whatever logged them: credentials and
# personal details.  Users are identified by user_id and user_guid instead.
SENSITIVE_KEY = re.compile(
    r'(?:\w*_)?(?:password|passwd|secret|token|authorization|cookie|api_?key|'
    r'first_name|last_name|full_name|given_name|family_name|display_name|email|phone|phone_number)',
    re.IGNORECASE,
)
REDACTED = '[redacted]'


def redact(logger, method_name, event_dict):
    ''' Mask the values of sensitive keys '''

    for key in event_dict:
        if key != 'event' and SENSITIVE_KEY.fullmatch(key):
            event_dict[key] = REDACTED
    return event_dict


def drop_skipped(logger, method_name, event_dict):
    ''' Drop lines bound with log_skip, e.g. requests for /metrics '''

    if event_dict.get('log_skip'):
        raise structlog.DropEvent
    return event_dict


def add_component(logger, method_name, event_dict):
    '''
    component: web or tasks, the deployment that wrote the line.  category:
    app unless the line says otherwise (request, auth, audit, task, external)
    '''

    event_dict.setdefault('component', COMPONENT)
    event_dict.setdefault('category', 'app')
    return event_dict


class DropHueyDuplicates:
    ''' Huey's lines repeated by task_failed and task_skipped_locked (apps.shared.tasks) '''

    MESSAGES = {'Unhandled exception in task %s.', 'Task %s not run, %s.'}

    def filter(self, record):
        return record.msg not in self.MESSAGES


FIRST_KEYS = ('timestamp', 'level', 'event', 'logger', 'category')


def order_keys(logger, method_name, event_dict):
    ''' Put the fields read first at the start of the line '''

    first = {key: event_dict.pop(key) for key in FIRST_KEYS if key in event_dict}
    return {**first, **event_dict}


COMPONENT = 'tasks' if os.environ.get('RUNNING_HUEY', '').lower() in ('1', 'true', 'yes') else 'web'

# Applied to every line, from structlog or plain logging
SHARED_PROCESSORS = [
    structlog.contextvars.merge_contextvars,
    structlog.stdlib.add_logger_name,
    structlog.stdlib.add_log_level,
    structlog.processors.TimeStamper(fmt='iso', utc=True),
    add_component,
]


def build_formatter(fmt):
    '''
    The formatter for the stdout handler: `json` (default) for OpenShift, or
    `console` for readable output when developing
    '''

    if fmt == 'console':
        final = [structlog.dev.ConsoleRenderer()]
    else:
        # tracebacks stay inside the one JSON line
        final = [
            structlog.processors.format_exc_info,
            order_keys,
            structlog.processors.JSONRenderer(serializer=json.dumps, default=str),
        ]

    return {
        '()': structlog.stdlib.ProcessorFormatter,
        'foreign_pre_chain': SHARED_PROCESSORS,
        'processors': [
            structlog.stdlib.ProcessorFormatter.remove_processors_meta,
            redact,
            *final,
        ],
    }


def build_logging(level='INFO', fmt='json', sql=False):
    '''
    A dictConfig for Django's LOGGING and gunicorn's logconfig_dict.  `sql`
    logs every query, parameters included, at DEBUG level with settings.DEBUG
    on: names and email addresses too, so it's for local use only
    '''

    level = (level or 'INFO').upper()
    quiet = 'WARNING' if level in ('DEBUG', 'INFO') else level  # never chattier than `level`

    return {
        'version': 1,
        'disable_existing_loggers': False,
        'formatters': {
            'structured': build_formatter(fmt),
        },
        'filters': {
            'huey_duplicates': {'()': DropHueyDuplicates},
        },
        'handlers': {
            'stdout': {
                'class': 'logging.StreamHandler',
                'stream': 'ext://sys.stdout',
                'formatter': 'structured',
            },
        },
        'root': {
            'handlers': ['stdout'],
            'level': level,
        },
        'loggers': {
            # Django's own handlers (stderr console, mail_admins) are replaced:
            # everything goes to the root handler
            'django': {'handlers': [], 'level': level, 'propagate': True},
            'django.server': {'handlers': [], 'level': quiet, 'propagate': True},

            # Repeats django-structlog's request_finished and request_failed
            # (which carry the request context), so it's dropped
            'django.request': {'handlers': [], 'level': 'CRITICAL', 'propagate': True},

            # SQL, with its parameters (personal details included): only when
            # asked for (LOG_SQL), at DEBUG and when settings.DEBUG is on
            'django.db.backends': {'handlers': [], 'level': 'DEBUG' if sql and level == 'DEBUG' else 'INFO',
                                   'propagate': True},

            # Huey's own lines repeat task_started, task_finished and
            # task_failed (apps.shared.tasks); its consumer's start up lines
            # are kept.  A handler here also stops run_huey adding its own
            # plain text one
            'huey': {'handlers': ['stdout'], 'level': quiet, 'propagate': False, 'filters': ['huey_duplicates']},
            'huey.consumer': {'level': level},
            'huey.consumer.Scheduler': {'level': quiet},  # "Enqueueing periodic task" every minute

            # gunicorn: worker starts, timeouts and crashes.  Its access log is
            # off; nginx and request_finished cover requests
            'gunicorn.error': {'handlers': ['stdout'], 'level': level, 'propagate': False},
            'gunicorn.access': {'handlers': [], 'level': 'CRITICAL', 'propagate': False},

            'urllib3': {'handlers': [], 'level': quiet, 'propagate': True},
        },
    }


def configure_structlog():
    ''' Send structlog's loggers through the stdlib handler built above '''

    structlog.configure(
        processors=[
            structlog.contextvars.merge_contextvars,
            drop_skipped,
            structlog.stdlib.filter_by_level,
            structlog.stdlib.add_logger_name,
            structlog.stdlib.add_log_level,
            structlog.stdlib.PositionalArgumentsFormatter(),
            structlog.processors.TimeStamper(fmt='iso', utc=True),
            structlog.processors.StackInfoRenderer(),
            add_component,
            structlog.stdlib.ProcessorFormatter.wrap_for_formatter,
        ],
        logger_factory=structlog.stdlib.LoggerFactory(),
        wrapper_class=structlog.stdlib.BoundLogger,
        cache_logger_on_first_use=True,
    )
