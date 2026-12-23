'''
Logging for RIDE: one JSON object per line on stdout, which OpenShift collects
and forwards to the SIEM.

structlog loggers (`structlog.get_logger(__name__)`) and plain `logging` calls,
including Django's, allauth's, Huey's and gunicorn's, all come out in the same
shape and carry the context bound for the request or task (request_id,
user_id, task_id and so on).

What the processes say outside requests and tasks is here too: a start that
fails (process_failed) and the commands manage.py runs (command_started and so
on).  A command run by hand has its stdout on the operator's terminal or in a
file, so it logs to stderr, which leaves stdout to what the command prints,
and a copy of every line goes to the container's stdout.

This module imports nothing from Django, so gunicorn's config can use it before
Django is set up.  README.md (Logging) describes the fields.
'''

import json
import logging
import os
import re
import sys
import threading
import time
from contextlib import contextmanager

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


# Free text that can quote personal details: tracebacks and error messages.
# Only these keys are searched, since every line pays for it
SCRUBBED_KEYS = ('exception', 'error', 'stack', 'reason', 'response_body')
FOREIGN_SCRUBBED_KEYS = (*SCRUBBED_KEYS, 'event')

# What the patterns below repeat without a limit follows fixed text ("Key (",
# "Failing row contains ("), so the time they take grows with the text and no
# faster: an SQL line can hold a geometry's 300,000 hex digits.  Addresses
# and query strings, which have no fixed text to start from, are found
# without a pattern (scrub_addresses, cut_query).
#
# PostgreSQL's "Key (email)=(someone@example.com) already exists." and
# "Failing row contains (1, someone@example.com, ...).".  It prints the values
# as they are, brackets and line breaks included, so they run to the words
# that follow them, or to the end of text that was cut short
KEY_VALUES = re.compile(
    r'(Key \([^\n]{0,500}?\)=\().*?'
    r'(?:\)(?= (?:already exists|is not present|is still referenced|conflicts with|is duplicated))|\Z)',
    re.DOTALL,
)
#
# SonarCloud says the lazy .*? in the two below only ever matches nothing
# (python:S6019), taking the \Z after it for an anchor that always holds.  It
# runs to the closing bracket, or to the end of text that was cut short:
# test_failing_row and test_both_keys_of_a_conflict fail if it doesn't.
#
# "... conflicts with existing key (room, during)=(4, [1,5))."
CONFLICTING_KEY = re.compile(
    r'(conflicts with (?:existing )?key \([^\n]{0,500}?\)=\().*?(?:\)(?=\.$)|\Z)',  # NOSONAR
    re.DOTALL | re.MULTILINE,
)
# A value can end a line with ")." itself, so the row runs to where the
# DETAIL does: a blank line, the next "CONTEXT:  " or "HINT:  ", or the end
FAILING_ROW = re.compile(
    r'(Failing row contains \().*?(?:\)(?=\.(?:\n\n|\n[A-Z]+: {2}|\n\Z|\Z))|\Z)',  # NOSONAR
    re.DOTALL,
)
# requests refuses a header whose value has a line break or leading space,
# or isn't text, and quotes the value, which can be a key or token:
# "... in header value: 'the-key\\n'" and
# "Header part (None) from ('X-API-KEY', None) must be of type str or bytes"
# (see scrub_header_parts).  A header's name stays: it says which one was wrong
HEADER_VALUE = re.compile(r'(in header value: ).*')
# "https://user:password@host/": what some URLs carry before the host, and
# the errors that quote the URL repeat
URL_CREDENTIALS = re.compile(r'''(?<=://)[^\s/@'"<>]{1,200}@''')
# What a URL or an address can't hold: text is split on these to look at one
# run of characters at a time
SEPARATORS = re.compile(r'''([\s'"<>]+)''')
# What a query string starts with, besides a letter, digit or underscore
QUERY_START = frozenset('%&=.~+-')


def _is_word(character):
    # what \w matches
    return character == '_' or character.isalnum()


def _is_local(character):
    return character in '.+-' or _is_word(character)


def _is_label(character):
    return character == '-' or _is_word(character)


def _local_run(text, end, floor):
    '''
    Where the run of local part characters ending at `end` starts.  None when
    there are none, or when the run began before `floor`, in text already
    replaced
    '''

    start = end
    while start > floor and _is_local(text[start - 1]):
        start -= 1
    if start == end or (start > 0 and _is_local(text[start - 1])):
        return None
    return start


def _address_start(text, at, floor):
    '''
    Where the address with its @ at `at` starts: the characters before the @,
    with up to three more runs joined to them by apostrophes (O'Brien)
    '''

    start = _local_run(text, at, floor)
    if start is None:
        return None

    for _ in range(3):
        if start - 1 <= floor or text[start - 1] != "'":
            break
        joined = _local_run(text, start - 1, floor)
        if joined is None:
            break
        start = joined
    return start


def _address_end(text, start):
    '''
    Where the domain starting at `start` ends: labels with a dot between them,
    or whatever could be part of a domain when it runs to the end of the text,
    which is an address the text was cut short in.  None when it is neither
    '''

    length = len(text)
    end = start
    while end < length and _is_label(text[end]):
        end += 1

    dotted = None
    if end > start:
        while end + 1 < length and text[end] == '.' and _is_label(text[end + 1]):
            end += 2
            while end < length and _is_label(text[end]):
                end += 1
            dotted = end
    if dotted is not None:
        return dotted

    while end < length and (text[end] == '.' or _is_label(text[end])):
        end += 1
    return length if end == length else None


def scrub_addresses(text):
    ''' `text` with its email addresses replaced.  Each @ is looked at once, with the characters around it '''

    parts = []
    done = 0
    at = text.find('@')
    while at >= 0:
        end = _address_end(text, at + 1)
        start = _address_start(text, at, done) if end is not None else None
        if start is not None:
            parts += [text[done:start], REDACTED]
            done = end
        at = text.find('@', max(at + 1, done))

    parts.append(text[done:])
    return ''.join(parts)


def scrub_cut_address(text):
    '''
    `text` without the start of an address at its very end ("... jane.doe@g"),
    for text that was cut to length before it got here
    '''

    at = text.rfind('@')
    if at < 0 or not all(character == '.' or _is_label(character) for character in text[at + 1:]):
        return text

    start = at
    while start > 0 and _is_local(text[start - 1]):
        start -= 1
    return text[:start] + REDACTED if start < at else text


def _position(rest):
    ''' The ":line:column" or ":line" that `rest` ends with, and the bracket after it: a stack frame's '''

    end = len(rest) - 1 if rest.endswith(')') else len(rest)
    start = end
    for _ in range(2):
        digits = start
        while digits > 0 and rest[digits - 1].isdecimal():
            digits -= 1
        if digits == start or digits == 0 or rest[digits - 1] != ':':
            break
        start = digits - 1
    return rest[start:] if start < end else ''


def _cut_query(run):
    '''
    `run`, which has no space or quote in it, without its query string:
    "/route.json?point=-123.1,49.2", which requests' errors quote with the
    whole URL.  A JavaScript stack's ":line:column" after it is kept, with its
    bracket.  Not the "?" of a regular expression in a traceback's source
    line: one after a bracket, with no "/" before it, or with nothing a query
    starts with after it ("/?$")
    '''

    start = 0
    while True:
        mark = run.find('?', start)
        if mark < 0:
            return run
        path = run[start:mark]
        after = run[mark + 1:mark + 2]
        if '/' in path and not path.endswith('(') and after and (after in QUERY_START or _is_word(after)):
            return run[:mark] + _position(run[mark + 1:])
        start = mark + 1


def cut_queries(text):
    ''' `text` with the query strings cut from its URLs '''

    runs = SEPARATORS.split(text)
    # every second one is what was between two runs
    for index in range(0, len(runs), 2):
        if '?' in runs[index]:
            runs[index] = _cut_query(runs[index])
    return ''.join(runs)


def scrub_header_parts(text):
    '''
    "Header part (value) from (name, value) must be of type ..." with both
    values masked.  A scan of each line rather than a regular expression, which
    backtracks over text that repeats "Header part (" (CodeQL's
    py/polynomial-redos)
    '''

    start, middle, end = 'Header part (', ') from ', ' must be of type'
    parts = []
    done = line_end = 0
    found = text.find(start)
    while found != -1:
        if found >= line_end:  # found again only on a new line, or the scan repeats the line
            line_end = text.find('\n', found)
            line_end = len(text) if line_end == -1 else line_end
        value = found + len(start)
        quoted = text.find(middle, value, line_end)
        closed = text.find(end, quoted + len(middle), line_end) if quoted != -1 else -1
        if closed == -1:
            # no match on this line: go on from the next
            found = text.find(start, line_end)
            continue
        parts.append(f'{text[done:value]}{REDACTED}{middle}{REDACTED}')
        done = closed
        found = text.find(start, closed)
    parts.append(text[done:])
    return ''.join(parts)


def scrub_text(text):
    ''' `text` without the personal details it quotes.  Most text can't hold any, which is cheap to see '''

    if ')=(' in text:
        text = KEY_VALUES.sub(rf'\g<1>{REDACTED})', text)
        text = CONFLICTING_KEY.sub(rf'\g<1>{REDACTED})', text)
    if 'Failing row contains (' in text:
        text = FAILING_ROW.sub(rf'\g<1>{REDACTED})', text)
    if 'eader ' in text:
        text = HEADER_VALUE.sub(rf'\g<1>{REDACTED}', text)
        text = scrub_header_parts(text)
    if '?' in text:
        text = cut_queries(text)
    if '@' in text:
        text = URL_CREDENTIALS.sub('', text)
        text = scrub_addresses(text)
    return text


def scrub(logger, method_name, event_dict):
    '''
    Mask personal details and secrets quoted in tracebacks and error messages,
    and in the text of plain logging lines: email addresses, the values of
    PostgreSQL's "Key (column)=(value)", URLs' query strings and invalid
    header values
    '''

    keys = SCRUBBED_KEYS if event_dict.get('_from_structlog', True) else FOREIGN_SCRUBBED_KEYS
    for key in keys:
        value = event_dict.get(key)
        if isinstance(value, BaseException):
            value = str(value)
        if isinstance(value, str):
            event_dict[key] = scrub_text(value)
    return event_dict


def drop_skipped(logger, method_name, event_dict):
    '''
    Drop lines bound with log_skip, e.g. requests for /metrics.  Not errors:
    a request that fails is logged wherever it was for
    '''

    if event_dict.pop('log_skip', False) and method_name not in ('error', 'exception', 'critical'):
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


def add_record_fields(logger, method_name, event_dict):
    ''' Fields that the filters below put on a plain logging record '''

    event_dict.update(getattr(event_dict['_record'], 'fields', {}))
    return event_dict


class DropHueyDuplicates:
    ''' Huey's lines repeated by task_failed and task_skipped_locked (apps.shared.tasks) '''

    MESSAGES = {'Unhandled exception in task %s.', 'Task %s not run, %s.'}

    def filter(self, record):
        return record.msg not in self.MESSAGES


class RateLimit:
    '''
    Let each of `messages` (logging templates) through once every `interval`
    seconds: the first at once, the rest dropped and counted in `suppressed`
    on the next one through.  The traceback, the same every time, is replaced
    by error_type and error.  Other messages pass untouched.

    For errors that repeat for as long as something is down, such as Huey's
    consumer without Redis.

    dictConfig adds a logger's filters each time it's applied and never takes
    one off (gunicorn applies build_logging(), then Django does), so a logger
    can hold several of these: the first to see a line decides for the rest.
    '''

    def __init__(self, messages, interval=60, clock=time.monotonic):
        self.messages = frozenset(messages)
        self.interval = interval
        self.clock = clock
        self.lock = threading.Lock()  # one filter serves every thread
        self.logged = {}  # message: (when it last went through, dropped since)

    def filter(self, record):
        if not isinstance(record.msg, str) or record.msg not in self.messages:
            return True
        if getattr(record, 'rate_limited', False):
            return True

        with self.lock:
            now = self.clock()
            last, suppressed = self.logged.get(record.msg, (None, 0))
            if last is not None and now - last < self.interval:
                self.logged[record.msg] = (last, suppressed + 1)
                return False
            self.logged[record.msg] = (now, 0)

        fields = {'suppressed': suppressed}
        if isinstance(record.exc_info, tuple) and record.exc_info[1] is not None:
            error = record.exc_info[1]
            # scrubbed before it's cut: half an address isn't recognized as one
            fields.update(error_type=type(error).__name__, error=scrub_text(str(error))[:500])
        record.exc_info = record.exc_text = None
        record.fields = fields
        record.rate_limited = True
        return True


# What Huey's workers and scheduler log, every second or so each, while Redis
# is unreachable
HUEY_OUTAGE_MESSAGES = (
    'Error reading from queue',
    'Error reading schedule.',
    'Error enqueueing periodic task %s.',
)


def request_fields(record):
    ''' One of Django's records in the shape of django-structlog's request lines '''

    request = getattr(record, 'request', None)
    return {
        'category': 'request',
        'code': getattr(record, 'status_code', None),
        'method': getattr(request, 'method', None),
        'path': getattr(request, 'path', None),  # without the query string
    }


class UnloggedRequestFailures:
    '''
    django.request repeats request_finished and request_failed, which carry
    the request's context, so its lines are dropped.  All but one kind: a 500
    for an exception django-structlog didn't log, because it was raised where
    its middleware couldn't (reading the user with the database down, say).
    Those are kept as request_failed, or the 500 would leave no trace.
    '''

    def filter(self, record):
        if not isinstance(record.exc_info, tuple) or getattr(record, 'status_code', 500) < 500:
            return False

        # django-structlog notes the exception on the request, then logs it.
        # Another one here means its own handler failed in between
        request = getattr(record, 'request', None)
        if getattr(request, '_raised_exception', None) is record.exc_info[1]:
            return False

        record.msg, record.args = 'request_failed', ()
        record.fields = request_fields(record)
        return True


MAX_HOST_LENGTH = 200


class DisallowedHosts:
    '''
    A Host header that isn't in ALLOWED_HOSTS.  Any scanner sends them, so
    it's a disallowed_host warning with the host, not Django's error and
    traceback
    '''

    def filter(self, record):
        # what get_host() read, before the check that failed
        raw_host = getattr(getattr(record, 'request', None), '_get_raw_host', None)
        host = raw_host() if raw_host is not None else None

        record.levelno, record.levelname = logging.WARNING, 'WARNING'
        record.exc_info = record.exc_text = None
        record.msg, record.args = 'disallowed_host', ()
        record.fields = {**request_fields(record), 'host': host and str(host)[:MAX_HOST_LENGTH]}

        # a warning now, so not for LOG_LEVEL=ERROR
        return logging.getLogger(record.name).isEnabledFor(logging.WARNING)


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
    The formatter for the `stdout` handler: `json` (default) for OpenShift, or
    `console` for readable output when developing
    '''

    remove_meta = structlog.stdlib.ProcessorFormatter.remove_processors_meta

    if fmt == 'console':
        # The renderer formats tracebacks itself, after scrub, so they're
        # printed as they are: this format is for local development only
        final = [scrub, remove_meta, structlog.dev.ConsoleRenderer()]
    else:
        # tracebacks stay inside the one JSON line, and are scrubbed once
        # they're text
        final = [
            structlog.processors.format_exc_info,
            scrub,
            remove_meta,
            order_keys,
            structlog.processors.JSONRenderer(serializer=json.dumps, default=str),
        ]

    return {
        '()': structlog.stdlib.ProcessorFormatter,
        'foreign_pre_chain': [*SHARED_PROCESSORS, add_record_fields],
        'processors': [redact, *final],
    }


# What PID 1 writes to: the stdout OpenShift collects
CONTAINER_STDOUT = '/proc/1/fd/1'


def detached_from_container():
    '''
    Whether this process's stdout is somewhere other than the container's.  A
    command run with `oc exec` or `oc rsh` writes to the operator's terminal,
    so nothing it logs reaches the SIEM.  PID 1 and whatever inherited its
    stdout (gunicorn, Huey, the start scripts' commands) are not.
    '''

    try:
        ours, containers = os.fstat(1), os.stat(CONTAINER_STDOUT)
    except OSError:  # no /proc (not Linux), PID 1 isn't ours to look at, or no stdout
        return False
    return (ours.st_dev, ours.st_ino) != (containers.st_dev, containers.st_ino)


# The manage.py commands that are a service: what they write is the log, and
# stdout is where it goes.  Any other command's stdout is what it prints
SERVICE_COMMANDS = ('run_huey', 'runserver')

# set for those other commands (leave_stdout_to_command)
stdout_is_output = False


def leave_stdout_to_command():
    '''
    For a command that prints (dumpdata, showmigrations): log to stderr
    wherever stdout goes.  That can be the container's and the command's own
    at once, when the command is what the container was started for: `docker
    compose run webapp python manage.py dumpdata > file`, `oc run`, a Job.
    The start scripts send their commands' stderr to stdout.
    '''

    global stdout_is_output
    stdout_is_output = True


def logs_to_stderr():
    return stdout_is_output or detached_from_container()


def container_writable():
    try:
        with open(CONTAINER_STDOUT, 'a'):
            return True
    except OSError:
        return False


def copies_to_container():
    '''
    Whether a detached process's lines are also written to the container's
    stdout.  LOG_TO_CONTAINER=false turns only the copy off: the lines still
    go to stderr, and stdout stays the command's
    '''

    if os.environ.get('LOG_TO_CONTAINER', 'true').lower() in ('0', 'false', 'no'):
        return False
    return container_writable()


def add_container_handler(config):
    '''
    Write every line to the container's stdout as well, as JSON whatever
    LOG_FORMAT says: that copy is the SIEM's
    '''

    config['formatters']['json'] = build_formatter('json')
    config['handlers']['container'] = {
        'class': 'logging.FileHandler',
        'filename': CONTAINER_STDOUT,
        'mode': 'a',
        'encoding': 'utf-8',
        'formatter': 'json',
    }
    for logger in (config['root'], *config['loggers'].values()):
        if 'stdout' in logger.get('handlers', ()):
            logger['handlers'] = [*logger['handlers'], 'container']


def build_logging(level='INFO', fmt='json', sql=False):
    '''
    A dictConfig for Django's LOGGING and gunicorn's logconfig_dict.  `sql`
    logs every query, parameters included, at DEBUG level with settings.DEBUG
    on: names and email addresses too, so it's for local use only.

    A process whose stdout isn't the container's (detached_from_container),
    and a manage.py command that isn't a service (leave_stdout_to_command),
    logs to stderr, so that its stdout holds what the command prints and
    nothing else: `dumpdata > file`, or a pipe.  The first gets a second
    handler too, which writes the same lines to the container's stdout as JSON.
    '''

    level = (level or 'INFO').upper()
    if level not in logging.getLevelNamesMapping():
        # said here, where it reads better than dictConfig's "Unable to
        # configure logger 'django'"
        raise ValueError(f'LOG_LEVEL is not a logging level: {level[:20]}')
    # FATAL and WARN are other names for CRITICAL and WARNING, which are the
    # ones compared with below
    level = logging.getLevelName(logging.getLevelNamesMapping()[level])
    detached = detached_from_container()
    quiet = 'WARNING' if level in ('DEBUG', 'INFO') else level  # never chattier than `level`

    config = {
        'version': 1,
        'disable_existing_loggers': False,
        'formatters': {
            'structured': build_formatter(fmt),
        },
        'filters': {
            'huey_duplicates': {'()': DropHueyDuplicates},
            'huey_outage': {'()': RateLimit, 'messages': HUEY_OUTAGE_MESSAGES},
            'request_failures': {'()': UnloggedRequestFailures},
            'disallowed_hosts': {'()': DisallowedHosts},
        },
        'handlers': {
            # named for where the containers' own processes write
            'stdout': {
                'class': 'logging.StreamHandler',
                'stream': 'ext://sys.stderr' if logs_to_stderr() else 'ext://sys.stdout',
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
            # (which carry the request context), so it's dropped, all but the
            # failures django-structlog didn't log
            'django.request': {'handlers': [], 'level': 'CRITICAL' if level == 'CRITICAL' else 'ERROR',
                               'propagate': True, 'filters': ['request_failures']},

            # A warning without the traceback.  Filters only see the lines of
            # their own logger, hence this one by name
            'django.security.DisallowedHost': {'filters': ['disallowed_hosts']},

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
            # "Enqueueing periodic task" every minute, hence quiet.  Without
            # Redis these two repeat the same errors every second
            'huey.consumer.Scheduler': {'level': quiet, 'filters': ['huey_outage']},
            'huey.consumer.Worker': {'filters': ['huey_outage']},

            # gunicorn: worker starts, timeouts and crashes.  Its access log is
            # off; nginx and request_finished cover requests
            'gunicorn.error': {'handlers': ['stdout'], 'level': level, 'propagate': False},
            'gunicorn.access': {'handlers': [], 'level': 'CRITICAL', 'propagate': False},

            'urllib3': {'handlers': [], 'level': quiet, 'propagate': True},

            # "/.env not found", once per settings module at every start: the
            # containers' settings come from the environment, not a file
            'environ': {'handlers': [], 'level': quiet, 'propagate': True},
        },
    }

    # A command run by hand (oc exec, oc rsh): its lines go to the pod's log
    # too.  Without permission to write there, they stay on the terminal
    if detached and copies_to_container():
        add_container_handler(config)

    return config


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


def failure_line(exc_info):
    ''' process_failed for an exception, as the JSON formatter would write it '''

    event_dict = {'event': 'process_failed', 'exc_info': exc_info}
    processors = (*SHARED_PROCESSORS, redact, structlog.processors.format_exc_info, scrub, order_keys)
    for processor in processors:
        event_dict = processor(logging.getLogger(__name__), 'critical', event_dict)
    return json.dumps(event_dict, default=str)


def write_line(line):
    '''
    To stdout, or to stderr when stdout is left to the command's own
    output (logs_to_stderr).  When stdout isn't the container's, the line
    goes to the container's stdout as well
    '''

    detached = detached_from_container()
    print(line, file=sys.stderr if logs_to_stderr() else sys.stdout, flush=True)
    if detached and copies_to_container():
        try:
            with open(CONTAINER_STDOUT, 'a', encoding='utf-8') as container:
                container.write(f'{line}\n')
        except OSError:
            pass


def readable_tracebacks():
    return os.environ.get('LOG_FORMAT', 'json').lower() == 'console'


def log_uncaught(exc_type, error, traceback):
    '''
    sys.excepthook: an uncaught exception as one process_failed line, where
    Python's traceback is a dozen lines of plain text.  Logging may not be set
    up yet (the settings may be what failed), so the line is written here.
    Python still exits with status 1.
    '''

    # Ctrl-C, developing, or an interactive prompt (manage.py shell), which
    # comes here with every mistake typed and carries on
    if not issubclass(exc_type, Exception) or readable_tracebacks() or hasattr(sys, 'ps1'):
        sys.__excepthook__(exc_type, error, traceback)
        return
    write_line(failure_line((exc_type, error, traceback)))


def log_process_failures():
    ''' For the top of a process: manage.py, gunicorn's config '''

    sys.excepthook = log_uncaught


@contextmanager
def exit_on_failure(status=1):
    '''
    log_uncaught for code whose caller catches the exception and prints it
    itself, as gunicorn does for its config and the app: write the line, then
    exit with `status`, the caller's own for that failure
    '''

    try:
        yield
    except SyntaxError:
        raise  # gunicorn --reload waits for the file to be fixed
    except Exception as error:
        if readable_tracebacks():
            raise
        # from the caller's line on, without this function's own frame
        write_line(failure_line((type(error), error, error.__traceback__.tb_next)))
        sys.exit(status)


class CommandLog:
    '''
    What manage.py logs about the command it runs: command_started, then
    command_finished, or command_failed when it raises or exits with an
    error.  `command` is bound for every line the command logs, its audit
    lines included.  Only the name is: the arguments can hold email addresses,
    and so can the message of the error a command exits with.
    '''

    logger = structlog.get_logger('manage')

    def __init__(self, argv):
        self.started_at = None
        # a name, not an option or whatever was typed in its place
        if len(argv) > 1 and argv[1].isidentifier():
            structlog.contextvars.bind_contextvars(command=argv[1])

    def started(self, known=True):
        '''
        Once Django has set logging up, before the command runs.  `known` is
        whether the name is one of Django's commands: anything else was typed
        in a command's place, and isn't logged
        '''

        if not known:
            structlog.contextvars.unbind_contextvars('command')
        if self.started_at is None:
            self.started_at = time.monotonic()
            self.logger.info('command_started', category='command')

    def __enter__(self):
        return self

    def __exit__(self, exc_type, error, traceback):
        # nothing to say if Django never got to the command: process_failed
        # says why
        if self.started_at is not None:
            self._log_outcome(exc_type, error, traceback)
        return False

    def _log_exit(self, error, details):
        ''' A command that ended with sys.exit() and a failing status '''

        # sys.exit('message') is status 1
        details['exit_code'] = error.code if isinstance(error.code, int) else 1
        # Django prints a CommandError and exits in its place: the error
        # is the exit's context.  Only its class is logged, since the
        # message quotes what was typed: a username, say
        cause = error.__context__
        if cause is not None:
            self.logger.error('command_failed', error_type=type(cause).__name__, **details)
        else:
            # no error behind it: the status may be the command's answer
            self.logger.warning('command_failed', **details)

    def _log_outcome(self, exc_type, error, traceback):
        ''' command_finished or command_failed, from how the command ended '''

        details = {'category': 'command', 'duration_ms': round((time.monotonic() - self.started_at) * 1000, 1)}
        exited = isinstance(error, SystemExit)

        if error is None or (exited and error.code in (None, 0)):
            self.logger.info('command_finished', **details)
        elif exited and error.code == 3 and os.environ.get('RUN_MAIN') == 'true':
            # Django's autoreloader stops runserver this way after a file
            # changes, and starts it again
            self.logger.info('command_finished', reloading=True, **details)
        elif exited:
            self._log_exit(error, details)
        elif any(cls.__name__ == 'CommandError' for cls in type(error).__mro__):
            # --traceback: Django raises the CommandError and doesn't exit in
            # its place.  Logged the same way, without its message, and the
            # operator still gets the traceback they asked for
            status = getattr(error, 'returncode', 1)
            self.logger.error('command_failed', error_type=type(error).__name__, exit_code=status, **details)
            sys.__excepthook__(exc_type, error, traceback)
            sys.exit(status)
        else:
            self.logger.error('command_failed', exc_info=error, **details)
            if isinstance(error, Exception) and logging.getLogger('manage').isEnabledFor(logging.ERROR):
                # Said once: exit as Python does for an uncaught exception,
                # without log_uncaught writing it again
                sys.exit(1)
