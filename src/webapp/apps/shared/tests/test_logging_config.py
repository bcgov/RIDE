import inspect
import io
import json
import logging
import logging.config
import sys
import threading
import time
from unittest.mock import patch

import huey.consumer
import requests
import structlog
from django.conf import settings
from django.contrib.auth.decorators import login_not_required
from django.db import IntegrityError, OperationalError
from django.http import HttpResponse
from django.test import RequestFactory, SimpleTestCase, TestCase, override_settings
from django.urls import path

from config.logging import (
    HUEY_OUTAGE_MESSAGES, MAX_HOST_LENGTH, REDACTED, DisallowedHosts, RateLimit, UnloggedRequestFailures,
    build_formatter, build_logging, drop_skipped, scrub, scrub_cut_address, scrub_text,
)

UNIQUE_EMAIL = ('duplicate key value violates unique constraint "users_user_email_key"\n'
                'DETAIL:  Key (email)=(jane.doe@gov.bc.ca) already exists.\n')


@login_not_required
def ok(request):
    return HttpResponse('ok')


@login_not_required
def boom(request):
    raise ValueError('boom')


@login_not_required
def unavailable(request):
    return HttpResponse('later', status=503)


def exported():
    return 'ride_events_total 3'


@login_not_required
def metrics(request):
    return HttpResponse(exported())


urlpatterns = [
    path('ok', ok),
    path('boom', boom),
    path('unavailable', unavailable),
    path('metrics', metrics),
]


def database_down(request):
    raise OperationalError('connection to server at "db" failed: Connection refused')


def make_record(name, level, message, *args, error=None, **extra):
    exc_info = (type(error), error, error.__traceback__) if error is not None else None
    record = logging.LogRecord(name, level, __file__, 1, message, args, exc_info)
    record.__dict__.update(extra)
    return record


class TestScrub(SimpleTestCase):
    def scrubbed(self, text, key='exception'):
        return scrub(None, 'error', {'event': 'failed', key: text})[key]

    def test_email_addresses(self):
        text = self.scrubbed('Mail to Jane <jane.doe+ride@gov.bc.ca>, bob@example.com refused')

        assert text == f'Mail to Jane <{REDACTED}>, {REDACTED} refused'

    def test_address_with_an_apostrophe(self):
        assert scrub_text("Mail to Pat.O'Brien@gov.bc.ca refused") == f'Mail to {REDACTED} refused'
        # the quotes around an address aren't part of it
        assert scrub_text("'jane@gov.bc.ca' and \"Pat.O'Brien@gov.bc.ca\"") == f"'{REDACTED}' and \"{REDACTED}\""
        assert scrub_text("it's a@b.ca") == f"it's {REDACTED}"

    def test_unique_key_values(self):
        text = self.scrubbed(UNIQUE_EMAIL)

        assert f'Key (email)=({REDACTED}) already exists.' in text
        assert 'users_user_email_key' in text  # which constraint is what's needed to debug it
        assert 'jane' not in text

    def test_key_values_with_brackets_and_several_columns(self):
        text = self.scrubbed('DETAIL:  Key (lower(username::text), organization_id)=(doe (jane), 4) already exists.\n'
                             'next line (kept)')

        assert text == (f'DETAIL:  Key (lower(username::text), organization_id)=({REDACTED}) already exists.\n'
                        'next line (kept)')

    def test_failing_row(self):
        text = self.scrubbed('DETAIL:  Failing row contains (4, Jane, Doe, null).')

        assert text == f'DETAIL:  Failing row contains ({REDACTED}).'

    def test_failing_row_with_line_breaks_and_brackets(self):
        # PostgreSQL prints the values as they are
        for row in ('4, Jane, called Jane Doe\nat home, 250-555-0100, null',
                    '12, Jane Doe, 250-555-0100, Please add me.\nThanks, Jane, null, 7',
                    '4, Jane (JD), Doe, first line\nsecond line, null',
                    '12, Jane (JD) Doe, Please add me.\nThanks, Jane, null, 7',
                    # a value whose own line ends as the row does
                    '4, Road closed (both directions).\nDetour via Hwy 5, Jane Doe, 250-555-0100, null'):
            text = scrub_text('null value in column "organization_id" violates not-null constraint\n'
                              f'DETAIL:  Failing row contains ({row}).\n'
                              '\nThe above exception was the direct cause of the following exception (kept):\n')

            assert text == ('null value in column "organization_id" violates not-null constraint\n'
                            f'DETAIL:  Failing row contains ({REDACTED}).\n'
                            '\nThe above exception was the direct cause of the following exception (kept):\n'), row

    def test_failing_row_ends_where_the_detail_does(self):
        row = '4, Road closed (both directions).\nCONTEXT (ours), Jane Doe, null'

        assert scrub_text(f'DETAIL:  Failing row contains ({row}).') == f'DETAIL:  Failing row contains ({REDACTED}).'
        assert scrub_text(f'DETAIL:  Failing row contains ({row}).\n') == \
            f'DETAIL:  Failing row contains ({REDACTED}).\n'
        assert scrub_text(f'DETAIL:  Failing row contains ({row}).\nCONTEXT:  SQL statement "INSERT" (kept)') == \
            f'DETAIL:  Failing row contains ({REDACTED}).\nCONTEXT:  SQL statement "INSERT" (kept)'
        # cut short: the rest is the row
        assert scrub_text(f'DETAIL:  Failing row contains ({row}') == f'DETAIL:  Failing row contains ({REDACTED})'

    def test_key_values_with_line_breaks(self):
        assert scrub_text('DETAIL:  Key (name)=(Jane\nDoe) already exists.') == \
            f'DETAIL:  Key (name)=({REDACTED}) already exists.'
        assert scrub_text('Key (first)=(Jane\nDoe) already exists.\nnext line (kept)') == \
            f'Key (first)=({REDACTED}) already exists.\nnext line (kept)'
        assert scrub_text('Key (name, note)=(Jane Doe, Please add me.\nThanks, Jane) already exists.') == \
            f'Key (name, note)=({REDACTED}) already exists.'

    def test_key_values_keep_what_follows_them(self):
        for said in ('is not present in table "users_rideuser".', 'is still referenced from table "events_event".',
                     'is duplicated.'):
            assert scrub_text(f'DETAIL:  Key (user_id)=(jdoe (Jane)) {said}\nnext (kept).') == \
                f'DETAIL:  Key (user_id)=({REDACTED}) {said}\nnext (kept).', said

    def test_both_keys_of_a_conflict(self):
        text = scrub_text('DETAIL:  Key (room, during)=(Jane (JD), [1,2)) conflicts with existing key '
                          '(room, during)=(John\nSmith, [1,3)).\nnext line (kept).')

        assert text == (f'DETAIL:  Key (room, during)=({REDACTED}) conflicts with existing key '
                        f'(room, during)=({REDACTED}).\nnext line (kept).')

    def test_text_cut_short_in_a_value(self):
        # by the frontend or by a caller, before it gets here
        assert scrub_text('x' * 489 + ' jane.doe@g') == 'x' * 489 + f' {REDACTED}'
        assert scrub_text('Mail to jane.doe@') == f'Mail to {REDACTED}'
        assert scrub_text('DETAIL:  Failing row contains (5, John,') == f'DETAIL:  Failing row contains ({REDACTED})'
        assert scrub_text('DETAIL:  Failing row contains (5, John, Smi') == \
            f'DETAIL:  Failing row contains ({REDACTED})'
        assert scrub_text('DETAIL:  Key (email)=(john.smith@gov') == f'DETAIL:  Key (email)=({REDACTED})'
        assert scrub_text('DETAIL:  Key (first)=(Jane\nDo') == f'DETAIL:  Key (first)=({REDACTED})'

    def test_address_cut_short_at_the_end(self):
        for text, scrubbed in (
            ('report from jane.doe@g', f'report from {REDACTED}'),
            ('report from jane.doe@', f'report from {REDACTED}'),
            # what is left of a second address after the first was replaced
            (f'{REDACTED}+jane@', f'{REDACTED}{REDACTED}'),
            ('jane.doe@gov.bc.ca said no', 'jane.doe@gov.bc.ca said no'),  # not at the end: scrub_text's
            ('no address here', 'no address here'),
            ('ends with @', 'ends with @'),
            ('', ''),
        ):
            assert scrub_cut_address(text) == scrubbed, text

    def test_addresses_one_after_another(self):
        assert scrub_text('a@b.ca, c@d.ca;e@f.ca') == f'{REDACTED}, {REDACTED};{REDACTED}'
        # more apostrophes than a name has: the last four parts are the address
        assert scrub_text("a'b'c'd'e@x.ca") == f"a'{REDACTED}"
        assert scrub_text('@x.ca and x@ y.ca') == '@x.ca and x@ y.ca'

    def test_scrubbing_twice_changes_nothing(self):
        # callers that cut the text scrub it first, and the formatter does again
        for text in (UNIQUE_EMAIL, 'DETAIL:  Failing row contains (5, John,', 'Key (email)=(john.smith@gov',
                     'at f (https://x/app.js?v=9:10:5)', "Mail to Pat.O'Brien@gov.bc.ca refused"):
            once = scrub_text(text)

            assert scrub_text(once) == once, text

    def test_user_name_and_password_in_a_url(self):
        text = self.scrubbed("Max retries exceeded for url: https://svc_user:s3cret@open511.example/api/events "
                             "and redis://:hunter2@redis:6379/0, then https://plain.example/a@b/c")

        assert 'https://open511.example/api/events' in text
        assert 'redis://redis:6379/0' in text
        assert 'svc_user' not in text
        assert 's3cret' not in text
        assert 'hunter2' not in text
        assert text.endswith('https://plain.example/a@b/c')  # after the host: not credentials

    def test_query_strings(self):
        text = self.scrubbed(
            "HTTPSConnectionPool(host='router.example', port=443): Max retries exceeded with url: "
            '/truck/route.json?points=-123.1%2C49.2&apiKey=secret-key (Caused by ConnectTimeoutError)\n'
            '404 Client Error: Not Found for url: https://geocoder.example/near.json?point=-123.1%2C49.2&maxDistance=5'
        )

        assert 'url: /truck/route.json (Caused by ConnectTimeoutError)' in text
        assert text.endswith('for url: https://geocoder.example/near.json')
        assert 'secret-key' not in text
        assert '123.1' not in text

    def test_javascript_stack_keeps_its_positions(self):
        # script URLs have a query string under the Vite dev server
        for frame, scrubbed in (
            ('at f (https://x/app.js?v=9:10:5)', 'at f (https://x/app.js:10:5)'),
            ('at render (https://ride.example/assets/index.js?v=abc123:10:5)',
             'at render (https://ride.example/assets/index.js:10:5)'),
            ('    at App (http://localhost:5173/app/root.jsx?t=1766000000000:42:7)',
             '    at App (http://localhost:5173/app/root.jsx:42:7)'),
            ('render@http://localhost:5173/app/root.jsx?t=17:42:7', 'render@http://localhost:5173/app/root.jsx:42:7'),
            ('at https://x/app.js?v=9:10\n', 'at https://x/app.js:10\n'),
        ):
            assert self.scrubbed(frame, 'stack') == scrubbed, frame

    def test_invalid_header_values(self):
        def refused(value):
            try:
                requests.Request('GET', 'https://gba.example/wfs', headers={'X-API-KEY': value}).prepare()
            except requests.exceptions.InvalidHeader as error:
                return str(error)
            raise AssertionError(value)

        for value in ('secret-key\n', ' secret-key', 'secret\r\nkey', b'secret-key\n', 12345):
            text = refused(value)
            scrubbed = scrub_text(text)

            assert str(value).strip() not in scrubbed, text
            assert 'secret' not in scrubbed, text
            assert REDACTED in scrubbed, text
        # the name says which header it was
        assert scrub_text(refused(12345)) == \
            f"Header part ({REDACTED}) from {REDACTED} must be of type str or bytes, not <class 'int'>"
        assert scrub_text("Invalid ... in header name: 'X-API-KEY '") == "Invalid ... in header name: 'X-API-KEY '"
        # one line's parts don't run into the next
        assert scrub_text('Header part (a) from \n(b) must be of type x') == 'Header part (a) from \n(b) must be of type x'
        assert scrub_text('Header part (a) from (b) must be of type x; Header part (c) from (d) must be of type y') == \
            f'Header part ({REDACTED}) from {REDACTED} must be of type x; Header part ({REDACTED}) from {REDACTED} must be of type y'

    def test_invalid_header_value_in_a_traceback(self):
        config = build_formatter('json')
        formatter = config.pop('()')(**config)
        key = '-'.join(('secret', 'key\n'))  # the traceback quotes this line, so not the key itself
        try:
            requests.get('https://gba.invalid/wfs', headers={'X-API-KEY': key}, timeout=1)
        except requests.exceptions.InvalidHeader as error:
            line = json.loads(formatter.format(make_record('apps.test', logging.ERROR, 'event_route_failed',
                                                            error=error)))

        assert 'InvalidHeader' in line['exception']
        assert 'secret-key' not in json.dumps(line)

    def test_invalid_header_value_in_an_open511_failure(self):
        from apps.events.open511 import describe_sync_failure

        try:
            requests.post('https://open511.invalid/events', headers={'X-API-KEY': 'secret-key\n'}, timeout=1)
        except requests.exceptions.InvalidHeader as error:
            details = describe_sync_failure(error)

        assert details['reason'] == 'InvalidHeader'
        assert 'secret-key' not in str(details)

    def test_traceback_lines_kept(self):
        text = ('  File "/usr/local/lib/python3.13/site-packages/django/db/backends/utils.py", line 105, in _execute\n'
                '    return self.cursor.execute(sql, params)\n'
                "    pattern = re.compile(r'/events/(?P<id>[0-9]+)$')\n"
                "    re_path(r'^api/events/?$', view)\n"
                '    @receiver(post_save, sender=Event)\n')

        assert self.scrubbed(text) == text

    def test_long_text_without_spaces_is_quick(self):
        # an SQL line with a geometry's hex, a base64 token, a path of slashes
        runs = ['a' * 100_000, '/' * 100_000, "a'" * 50_000, '0123456789abcdef' * 18_750, '/a' * 50_000,
                'a@' * 50_000, '/?' * 50_000, 'Key (' * 20_000, '/x?a=' + ':1' * 50_000 + 'z',
                'Header part (' * 10_000, 'Header part () from ' + ') from ' * 15_000,
                'in header value: ' * 10_000, 'Header part (a) from (b) must be of type x ' * 10_000]
        # with and without something for each pattern to look at
        tails = ['', ' x@y.example /a?b=1 Key (a)=(b) already exists. Failing row contains (1).', '@', '?']

        for run in runs:
            for text in [run + tail for tail in tails] + [tail + ' ' + run for tail in tails]:
                started = time.perf_counter()
                scrub_text(text)

                assert time.perf_counter() - started < 1, (run[:10], len(text))

        for run in runs[:4]:
            assert scrub_text(run) == run

    def test_only_free_text_keys(self):
        event = scrub(None, 'error', {
            'event': 'sync_failed', 'url': 'https://open511.example/events?id=5', 'note': 'jane.doe@gov.bc.ca',
            'error': 'jane.doe@gov.bc.ca', 'reason': 'jane.doe@gov.bc.ca', 'response_body': 'jane.doe@gov.bc.ca',
            'stack': 'jane.doe@gov.bc.ca', 'duration_ms': 12.5,
        })

        for key in ('error', 'reason', 'response_body', 'stack'):
            assert event[key] == REDACTED, key
        # not searched: keys like these are named for what they hold, and
        # redact() covers the sensitive names
        assert event['note'] == 'jane.doe@gov.bc.ca'
        assert event['url'] == 'https://open511.example/events?id=5'
        assert event['duration_ms'] == 12.5

    def test_exception_passed_as_a_value(self):
        event = scrub(None, 'error', {'event': 'save_failed', 'error': IntegrityError(UNIQUE_EMAIL)})

        assert 'jane' not in event['error']
        assert REDACTED in event['error']

    def test_event_text_of_plain_logging_only(self):
        plain = scrub(None, 'info', {'event': 'Sent to jane.doe@gov.bc.ca', '_from_structlog': False})
        structured = scrub(None, 'info', {'event': 'Sent to jane.doe@gov.bc.ca', '_from_structlog': True})

        assert plain['event'] == f'Sent to {REDACTED}'
        assert structured['event'] == 'Sent to jane.doe@gov.bc.ca'  # event names, not text

    def test_console_format_scrubs_too(self):
        config = build_formatter('console')
        formatter = config.pop('()')(**config)

        line = formatter.format(make_record('apps.test', logging.WARNING, 'Mail to %s refused', 'jane.doe@gov.bc.ca'))

        assert REDACTED in line
        assert 'jane' not in line


class TestRateLimit(SimpleTestCase):
    def setUp(self):
        self.now = 1000.0
        self.limit = RateLimit(['Error reading from queue', 'Error enqueueing periodic task %s.'], interval=60,
                               clock=lambda: self.now)

    def record(self, message='Error reading from queue', *args, error=None):
        if error is None:
            error = ConnectionError('Error 111 connecting to redis:6379. Connection refused.')
        return make_record('huey.consumer.Worker', logging.ERROR, message, *args, error=error)

    def test_first_line_through_at_once_without_traceback(self):
        record = self.record()

        assert self.limit.filter(record)
        assert record.exc_info is None
        assert record.fields == {
            'suppressed': 0,
            'error_type': 'ConnectionError',
            'error': 'Error 111 connecting to redis:6379. Connection refused.',
        }
        assert record.levelno == logging.ERROR
        assert record.getMessage() == 'Error reading from queue'

    def test_one_line_per_interval_with_the_count(self):
        assert self.limit.filter(self.record())

        for seconds in (1, 20, 59.9):
            self.now = 1000.0 + seconds
            assert not self.limit.filter(self.record())

        self.now = 1060.0
        record = self.record()
        assert self.limit.filter(record)
        assert record.fields['suppressed'] == 3

        # counted from the last line through, not from the first
        self.now = 1119.0
        assert not self.limit.filter(self.record())
        self.now = 1120.0
        record = self.record()
        assert self.limit.filter(record)
        assert record.fields['suppressed'] == 1

    def test_templates_limited_apart(self):
        assert self.limit.filter(self.record())
        assert not self.limit.filter(self.record())

        # one template whatever the task, or it's a line per task every minute
        first = self.record('Error enqueueing periodic task %s.', 'apps.events.tasks.sync: 1')
        assert self.limit.filter(first)
        assert first.getMessage() == 'Error enqueueing periodic task apps.events.tasks.sync: 1.'
        assert not self.limit.filter(self.record('Error enqueueing periodic task %s.', 'apps.events.tasks.clear: 2'))

    def test_other_messages_untouched(self):
        for _ in range(3):
            record = self.record('Unhandled error during execution of task %s.', 'task-1')

            assert self.limit.filter(record)
            assert record.exc_info is not None
            assert not hasattr(record, 'fields')

    def test_line_without_an_exception(self):
        record = make_record('huey.consumer.Worker', logging.ERROR, 'Error reading from queue')

        assert self.limit.filter(record)
        assert record.fields == {'suppressed': 0}

    def test_long_error_cut(self):
        record = self.record(error=ConnectionError('x' * 2000))

        assert self.limit.filter(record)
        assert len(record.fields['error']) == 500

    def test_error_scrubbed_before_it_is_cut(self):
        # cut first, the address would lose its end and no longer look like one
        record = self.record(error=ConnectionError('x' * 492 + ' jane.doe@gov.bc.ca'))

        assert self.limit.filter(record)
        assert record.fields['error'] == ('x' * 492 + f' {REDACTED}')[:500]
        assert 'jane' not in record.fields['error']

    def test_threads_lose_no_count(self):
        # switch threads often enough to land between the count's read and write
        self.addCleanup(sys.setswitchinterval, sys.getswitchinterval())
        sys.setswitchinterval(1e-6)
        through = []

        def log():
            for _ in range(500):
                if self.limit.filter(self.record()):
                    through.append(1)

        threads = [threading.Thread(target=log) for _ in range(8)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()

        assert len(through) == 1

        self.now += 60
        record = self.record()
        assert self.limit.filter(record)
        assert record.fields['suppressed'] == 8 * 500 - 1

    def test_two_on_one_logger_act_as_one(self):
        # gunicorn's logging config and then Django's each add the filter
        second = RateLimit(self.limit.messages, interval=60, clock=lambda: self.now - 0.001)

        def through(record):
            return self.limit.filter(record) and second.filter(record)

        first = self.record()
        assert through(first)
        assert first.fields['error_type'] == 'ConnectionError'
        assert not through(self.record())

        self.now += 60
        later = self.record()
        assert through(later)
        assert (later.fields['suppressed'], later.fields['error_type']) == (1, 'ConnectionError')

    def test_huey_outage_messages(self):
        # the templates as the installed Huey spells them; a change there
        # would bring the flood back
        source = inspect.getsource(huey.consumer)

        assert len(HUEY_OUTAGE_MESSAGES) == 3
        for message in HUEY_OUTAGE_MESSAGES:
            # in its quotes, or 'Error enqueueing %s.' would do for the periodic one
            assert repr(message) in source, message


class TestUnloggedRequestFailures(SimpleTestCase):
    def setUp(self):
        self.keep = UnloggedRequestFailures().filter
        self.request = RequestFactory().get('/api/events?term=private')
        self.error = OperationalError('connection refused')

    def record(self, level=logging.ERROR, status_code=500, **kwargs):
        kwargs.setdefault('request', self.request)
        return make_record('django.request', level, '%s: %s', 'Internal Server Error', '/api/events',
                           status_code=status_code, **kwargs)

    def test_exception_not_logged_yet_is_kept_as_request_failed(self):
        record = self.record(error=self.error)

        assert self.keep(record)
        assert record.getMessage() == 'request_failed'
        assert record.fields == {'category': 'request', 'code': 500, 'method': 'GET', 'path': '/api/events'}
        assert record.exc_info[1] is self.error  # for the traceback

    def test_exception_django_structlog_logged_is_dropped(self):
        self.request._raised_exception = self.error

        assert not self.keep(self.record(error=self.error))

    def test_another_exception_than_the_one_logged_is_kept(self):
        # django-structlog's handler failed too, after noting the first
        # exception: reading the user again with the database still down
        self.request._raised_exception = OperationalError('connection refused')

        assert self.keep(self.record(error=self.error))

    def test_responses_without_an_exception_are_dropped(self):
        assert not self.keep(self.record())  # a view returned 500 or 503
        assert not self.keep(self.record(logging.WARNING, 404))

    def test_client_errors_with_an_exception_are_dropped(self):
        # Forbidden (Permission denied) and Bad Request carry their exception
        assert not self.keep(self.record(logging.WARNING, 403, error=PermissionError('no')))
        assert not self.keep(self.record(logging.WARNING, 400, error=ValueError('bad')))

    def test_record_without_a_request(self):
        record = self.record(error=self.error, request=None)

        assert self.keep(record)
        assert record.fields == {'category': 'request', 'code': 500, 'method': None, 'path': None}

    def test_kept_by_a_second_filter_too(self):
        # gunicorn's logging config and then Django's each add the filter
        record = self.record(error=self.error)

        assert self.keep(record)
        assert UnloggedRequestFailures().filter(record)
        assert record.getMessage() == 'request_failed'
        assert record.fields['path'] == '/api/events'


class TestDisallowedHosts(SimpleTestCase):
    def record(self, host):
        request = RequestFactory().get('/api/events?term=private', HTTP_HOST=host)
        message = f"Invalid HTTP_HOST header: '{host}'. You may need to add '{host}' to ALLOWED_HOSTS."
        return make_record('django.security.DisallowedHost', logging.ERROR, message, error=ValueError(message),
                           status_code=400, request=request)

    def test_warning_with_the_host_and_no_traceback(self):
        record = self.record('evil.example.com')
        logger = logging.getLogger('django.security.DisallowedHost')
        logger.setLevel(logging.WARNING)  # under tests LOG_LEVEL is CRITICAL
        self.addCleanup(logger.setLevel, logging.NOTSET)

        assert DisallowedHosts().filter(record)
        assert (record.levelno, record.levelname) == (logging.WARNING, 'WARNING')
        assert record.exc_info is None
        assert record.getMessage() == 'disallowed_host'
        assert record.fields == {'category': 'request', 'code': 400, 'method': 'GET', 'path': '/api/events',
                                 'host': 'evil.example.com'}

    def test_long_host_cut(self):
        record = self.record('a' * 5000 + '.example.com')

        DisallowedHosts().filter(record)

        assert record.fields['host'] == 'a' * MAX_HOST_LENGTH

    def test_dropped_when_warnings_are_off(self):
        logger = logging.getLogger('django.security.DisallowedHost')
        logger.setLevel(logging.ERROR)  # whatever LOG_LEVEL the tests run with
        self.addCleanup(logger.setLevel, logging.NOTSET)

        assert not DisallowedHosts().filter(self.record('evil.example.com'))

    def test_record_without_a_request(self):
        record = make_record('django.security.DisallowedHost', logging.ERROR, 'Invalid HTTP_HOST header',
                             status_code=400)

        DisallowedHosts().filter(record)

        assert record.fields['host'] is None


class TestDropSkipped(SimpleTestCase):
    def test_lines_bound_with_log_skip_are_dropped(self):
        for method in ('debug', 'info', 'warning'):
            with self.assertRaises(structlog.DropEvent):
                drop_skipped(None, method, {'event': 'request_finished', 'log_skip': True})

    def test_errors_are_kept(self):
        # logger.exception() arrives as error
        for method in ('error', 'exception', 'critical'):
            line = drop_skipped(None, method, {'event': 'request_failed', 'log_skip': True})

            assert line == {'event': 'request_failed'}, method

    def test_other_lines_untouched(self):
        assert drop_skipped(None, 'info', {'event': 'request_finished'}) == {'event': 'request_finished'}


class LoggedLines:
    ''' Logging set up as build_logging() says, written to self.stream '''

    level = 'INFO'

    def setUp(self):
        super().setUp()
        self.stream = io.StringIO()
        config = build_logging(self.level)
        config['handlers']['stdout']['stream'] = self.stream

        # as when a process starts: dictConfig adds a logger's filters to the
        # ones it has from the last time, here the other tests'
        for name, logger in config['loggers'].items():
            if 'filters' in logger:
                logging.getLogger(name).filters.clear()
        logging.config.dictConfig(config)
        self.addCleanup(logging.config.dictConfig, settings.LOGGING)
        self.addCleanup(structlog.contextvars.clear_contextvars)

    def lines(self, event=None):
        lines = [json.loads(line) for line in self.stream.getvalue().splitlines()]
        return [line for line in lines if event is None or line['event'] == event]

    def from_logger(self, name):
        return [line for line in self.lines() if line['logger'] == name]


@override_settings(ROOT_URLCONF=__name__)
class TestRequestLines(LoggedLines, TestCase):
    def setUp(self):
        super().setUp()
        self.client.raise_request_exception = False

    def test_failure_reading_the_user_is_logged(self):
        # with the database down, the middleware that logs requests fails
        # reading the user, before the view and again in its error handler
        with patch('django.contrib.auth.middleware.get_user', database_down):
            response = self.client.get('/ok?term=private')

        assert response.status_code == 500
        [failed] = self.lines('request_failed')
        assert (failed['level'], failed['category'], failed['code']) == ('error', 'request', 500)
        assert (failed['method'], failed['path']) == ('GET', '/ok')
        assert 'OperationalError: connection to server at "db" failed' in failed['exception']
        assert 'private' not in self.stream.getvalue()
        assert not self.lines('Internal Server Error: /ok')

    def test_view_exception_logged_once(self):
        response = self.client.get('/boom')

        assert response.status_code == 500
        [failed] = self.lines('request_failed')
        assert failed['logger'] == 'django_structlog.middlewares.request'
        assert 'ValueError: boom' in failed['exception']
        assert not self.from_logger('django.request')

    def test_responses_logged_once(self):
        assert self.client.get('/missing').status_code == 404
        assert self.client.get('/unavailable').status_code == 503

        assert [line['code'] for line in self.lines('request_finished')] == [404, 503]
        assert not self.from_logger('django.request')

    def test_metrics_request_that_fails_is_logged(self):
        # /metrics keeps its scrapes out of the log, not the one that fails
        assert self.client.get('/metrics').status_code == 200
        assert self.lines() == []

        with patch(f'{__name__}.exported', side_effect=RuntimeError('exporter broke')):
            response = self.client.get('/metrics')

        assert response.status_code == 500
        [failed] = self.lines()
        assert (failed['event'], failed['level'], failed['path']) == ('request_failed', 'error', '/metrics')
        assert failed['logger'] == 'django_structlog.middlewares.request'
        assert 'RuntimeError: exporter broke' in failed['exception']
        assert 'log_skip' not in failed

    def test_disallowed_host(self):
        response = self.client.get('/ok?term=private', HTTP_HOST='evil.example.com')

        assert response.status_code == 400
        [line] = self.from_logger('django.security.DisallowedHost')
        assert (line['level'], line['event'], line['host']) == ('warning', 'disallowed_host', 'evil.example.com')
        assert (line['category'], line['code'], line['method'], line['path']) == ('request', 400, 'GET', '/ok')
        assert 'exception' not in line
        assert 'private' not in self.stream.getvalue()


@override_settings(ROOT_URLCONF=__name__)
class TestErrorLevel(LoggedLines, TestCase):
    level = 'ERROR'

    def test_disallowed_host_is_a_warning(self):
        self.client.get('/ok', HTTP_HOST='evil.example.com')

        assert self.lines() == []

    def test_request_failures_kept(self):
        self.client.raise_request_exception = False

        with patch('django.contrib.auth.middleware.get_user', database_down):
            self.client.get('/ok')

        assert len(self.lines('request_failed')) == 1


class TestHueyOutage(LoggedLines, SimpleTestCase):
    def fail(self, logger, message, *args):
        try:
            raise ConnectionError('Error 111 connecting to redis:6379. Connection refused.')
        except ConnectionError:
            logging.getLogger(logger).exception(message, *args)

    def test_one_short_line_per_message(self):
        for _ in range(5):
            self.fail('huey.consumer.Worker', 'Error reading from queue')
            self.fail('huey.consumer.Scheduler', 'Error reading schedule.')
            self.fail('huey.consumer.Scheduler', 'Error enqueueing periodic task %s.', 'apps.events.tasks.sync: 1')

        lines = self.lines()
        assert [line['event'] for line in lines] == [
            'Error reading from queue',
            'Error reading schedule.',
            'Error enqueueing periodic task apps.events.tasks.sync: 1.',
        ]
        for line in lines:
            assert (line['level'], line['error_type'], line['suppressed']) == ('error', 'ConnectionError', 0)
            assert line['error'] == 'Error 111 connecting to redis:6379. Connection refused.'
            assert 'exception' not in line

    def test_count_on_the_next_line_through(self):
        for _ in range(5):
            self.fail('huey.consumer.Worker', 'Error reading from queue')

        [limit] = logging.getLogger('huey.consumer.Worker').filters
        started = limit.clock()
        with patch.object(limit, 'clock', return_value=started + limit.interval):
            self.fail('huey.consumer.Worker', 'Error reading from queue')

        first, second = self.lines('Error reading from queue')
        assert (first['suppressed'], second['suppressed']) == (0, 4)

    def test_workers_and_scheduler_share_the_limit(self):
        [worker] = logging.getLogger('huey.consumer.Worker').filters
        [scheduler] = logging.getLogger('huey.consumer.Scheduler').filters

        assert worker is scheduler
        assert worker.interval == 60

    def test_other_huey_errors_keep_their_traceback(self):
        for _ in range(2):
            self.fail('huey.consumer.Worker', 'Unhandled error during execution of task %s.', 'task-1')
            self.fail('huey.consumer.Scheduler', 'Error enqueueing %s.', 'apps.events.tasks.sync: 1')

        lines = self.lines()
        assert len(lines) == 4
        for line in lines:
            assert 'ConnectionError' in line['exception']
            assert 'suppressed' not in line

    def test_duplicates_of_task_lines_still_dropped(self):
        self.fail('huey', 'Unhandled exception in task %s.', 'task-1')

        assert self.lines() == []


class TestScrubbedOutput(LoggedLines, SimpleTestCase):
    def test_structlog_line(self):
        try:
            raise IntegrityError(UNIQUE_EMAIL)
        except IntegrityError:
            structlog.get_logger('apps.test').exception(
                'user_save_failed', user_id=7,
                error='404 Client Error: Not Found for url: https://geocoder.example/near.json?point=-123.1%2C49.2')

        [line] = self.lines()
        assert line['event'] == 'user_save_failed'
        assert line['user_id'] == 7
        assert line['error'] == '404 Client Error: Not Found for url: https://geocoder.example/near.json'
        assert f'Key (email)=({REDACTED}) already exists.' in line['exception']
        assert 'IntegrityError' in line['exception']
        assert 'jane' not in self.stream.getvalue()

    def test_plain_logging_line(self):
        try:
            raise IntegrityError(UNIQUE_EMAIL)
        except IntegrityError:
            logging.getLogger('apps.test').exception('Could not save %s', 'jane.doe@gov.bc.ca')

        [line] = self.lines()
        assert line['event'] == f'Could not save {REDACTED}'
        assert f'Key (email)=({REDACTED}) already exists.' in line['exception']
        assert 'jane' not in self.stream.getvalue()


class TestLevels(SimpleTestCase):
    def test_django_request_logs_errors_only(self):
        for level, expected in (('DEBUG', 'ERROR'), ('INFO', 'ERROR'), ('WARNING', 'ERROR'), ('ERROR', 'ERROR'),
                                ('CRITICAL', 'CRITICAL'), ('FATAL', 'CRITICAL'), ('WARN', 'ERROR')):
            assert build_logging(level)['loggers']['django.request']['level'] == expected, level

    def test_other_names_for_a_level(self):
        for level, name in (('FATAL', 'CRITICAL'), ('fatal', 'CRITICAL'), ('WARN', 'WARNING')):
            config = build_logging(level)

            assert config['root']['level'] == config['loggers']['django']['level'] == name, level
