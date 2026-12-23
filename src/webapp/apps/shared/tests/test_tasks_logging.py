import logging
import smtplib
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import Mock, patch

import requests
import structlog
from django.test import SimpleTestCase, override_settings
from huey.contrib.djhuey import HUEY
from huey.exceptions import TaskLockedException

from apps.events import tasks
from apps.events.models import Event, QueuedEventNotification
from apps.events.tests.notification_utils import NotificationTestCase
from apps.shared import helpers, http
from apps.shared.tasks import LOCKED_ESCALATE, LOCKED_REPEAT, locked_skips, log_task_finished, log_task_started
from config.logging import DropHueyDuplicates, build_logging
from .utils import capture, events


class TestHttpCall(SimpleTestCase):
    url = 'https://router.example/route.json?apiKey=secret-key&points=1,2'

    def test_success(self):
        send = Mock(return_value=Mock(status_code=200))

        with capture() as logs:
            http.call('route_planner', 'GET', send, self.url, headers={'apiKey': 'secret-key'})

        assert send.call_args.kwargs['timeout'] == http.DEFAULT_TIMEOUT
        [line] = events(logs, 'external_request')
        assert (line['log_level'], line['category'], line['service'], line['status_code']) == \
            ('info', 'external', 'route_planner', 200)
        assert line['url'] == 'https://router.example/route.json'
        assert line['duration_ms'] >= 0
        assert 'secret-key' not in str(logs)

    def test_user_name_and_password_in_the_url_are_not_logged(self):
        url = 'https://svc_user:s3cret@open511.example:8443/api/events?key=1'
        error = requests.ConnectionError(f"HTTPSConnectionPool(host='open511.example'): failed for url: {url}")

        with capture() as logs:
            http.call('open511', 'POST', Mock(return_value=Mock(status_code=200)), url)
            with self.assertRaises(requests.ConnectionError):
                http.call('open511', 'POST', Mock(side_effect=error), url)

        assert [line['url'] for line in logs] == ['https://open511.example:8443/api/events'] * 2
        assert 'svc_user' not in str(logs)
        assert 's3cret' not in str(logs)

    def test_an_invalid_header_is_not_quoted(self):
        # requests refuses a value with a line break, quoting it, before it connects
        with capture() as logs, self.assertRaises(requests.exceptions.InvalidHeader):
            http.call('gba', 'GET', requests.get, 'https://gba.invalid/wfs', headers={'X-API-KEY': 'secret-key\n'})

        [line] = events(logs, 'external_request_failed')
        assert (line['log_level'], line['error_type']) == ('error', 'InvalidHeader')
        assert 'in header value: [redacted]' in line['error']
        assert 'secret-key' not in str(logs)

    def test_urls_described(self):
        for url, described in (('https://router.example/route.json?a=1', 'https://router.example/route.json'),
                               ('http://[::1]:8080/x', 'http://[::1]:8080/x'),
                               ('https://user@host.example', 'https://host.example'),
                               ('https://host.example:port/x', 'https://host.example/x'),
                               ('', '://')):
            assert http.describe(url) == described, url

    def test_server_error(self):
        with capture() as logs:
            http.call('open511', 'POST', Mock(return_value=Mock(status_code=503)), self.url, timeout=5)

        [line] = events(logs, 'external_request')
        assert (line['log_level'], line['status_code']) == ('error', 503)

    def test_client_error(self):
        with capture() as logs:
            http.call('geocoder', 'GET', Mock(return_value=Mock(status_code=404)), self.url)

        [line] = events(logs, 'external_request')
        assert (line['log_level'], line['status_code']) == ('warning', 404)

    def test_timeout(self):
        error = requests.Timeout(f'Read timed out. (url: {self.url})')

        with capture() as logs, self.assertRaises(requests.Timeout):
            http.call('keycloak', 'POST', Mock(side_effect=error), self.url)

        [line] = events(logs, 'external_request_failed')
        assert (line['log_level'], line['service'], line['error_type']) == ('error', 'keycloak', 'Timeout')
        assert 'secret-key' not in str(logs)

    def test_long_error_is_scrubbed_before_it_is_cut(self):
        # cut to 500 characters first, this would end 'jane.doe'
        error = requests.ConnectionError('x' * 491 + ' jane.doe@gov.bc.ca')

        with capture() as logs, self.assertRaises(requests.ConnectionError):
            http.call('open511', 'POST', Mock(side_effect=error), self.url)

        [line] = events(logs, 'external_request_failed')
        assert len(line['error']) <= 500
        assert 'jane.doe' not in line['error']

    def test_quiet_failures(self):
        send = Mock(return_value=Mock(status_code=503))

        with capture() as logs:
            http.call('open511', 'POST', send, self.url, quiet=True)
            http.call('open511', 'POST', Mock(return_value=Mock(status_code=404)), self.url, quiet=True)
            with self.assertRaises(requests.Timeout):
                http.call('open511', 'POST', Mock(side_effect=requests.Timeout('timed out')), self.url, quiet=True)

        assert 'quiet' not in send.call_args.kwargs
        assert [(line['event'], line['log_level']) for line in logs] == \
            [('external_request', 'debug'), ('external_request', 'debug'), ('external_request_failed', 'debug')]

    def test_quiet_does_not_hide_a_success(self):
        with capture() as logs:
            http.call('open511', 'POST', Mock(return_value=Mock(status_code=200)), self.url, quiet=True)
            http.call('open511', 'POST', Mock(return_value=Mock(status_code=302)), self.url, quiet=True)

        assert [(line['event'], line['log_level'], line['status_code']) for line in logs] == \
            [('external_request', 'info', 200), ('external_request', 'info', 302)]


class TestEmailImages(SimpleTestCase):
    def test_missing_image_is_logged_and_left_out(self):
        with capture() as logs:
            images = helpers.get_used_email_images('<img src="cid:no-such-image">')

        assert images == {}
        [line] = events(logs, 'email_image_missing')
        assert (line['log_level'], line['image']) == ('error', 'no-such-image.png')


class TestHueyHooks(SimpleTestCase):
    def setUp(self):
        locked_skips.clear()
        self.addCleanup(locked_skips.clear)

    def task(self, name='send_queued_event_notifications_task'):
        return SimpleNamespace(id='task-1', name=name, retries=0)

    def finish(self, value=None, exception=None, task=None):
        ''' Run a task through the hooks; returns its last line '''

        task = task or self.task()
        with capture() as logs:
            log_task_started(task)
            log_task_finished(task, value, exception)
        return logs[-1]

    def test_registered(self):
        assert 'log-task-started' in HUEY._pre_execute
        assert 'log-task-finished' in HUEY._post_execute

    def test_finished(self):
        task = self.task()

        with capture() as logs:
            log_task_started(task)
            structlog.get_logger('apps.events.tasks').info('inside')
            log_task_finished(task, {'emails_sent': 2}, None)
            structlog.get_logger('apps.events.tasks').info('after')

        started, inside, finished, after = logs
        assert (started['event'], started['category'], started['task_id']) == ('task_started', 'task', 'task-1')
        assert started['log_level'] == 'debug'
        assert (inside['task_name'], inside['source']) == ('send_queued_event_notifications_task', 'task')
        assert (finished['event'], finished['log_level']) == ('task_finished', 'info')
        assert finished['result'] == {'emails_sent': 2}
        assert finished['duration_ms'] >= 0
        assert 'task_id' not in after

    def test_failed_and_locked(self):
        task = self.task()

        with capture() as logs:
            log_task_started(task)
            log_task_finished(task, None, ValueError('bad data'))
            log_task_started(task)
            log_task_finished(task, None, TaskLockedException('locked'))

        [failed] = events(logs, 'task_failed')
        assert failed['log_level'] == 'error'
        assert isinstance(failed['exc_info'], ValueError)
        [skipped] = events(logs, 'task_skipped_locked')
        assert (skipped['log_level'], skipped['consecutive_skips']) == ('warning', 1)

    def test_idle_runs_are_debug(self):
        for nothing in (0, {'emails_sent': 0}, {'synced': 0, 'failed': 0}, {'purged': 0}, {'sent': 0, 'ok': False}):
            finished = self.finish(nothing)
            assert (finished['event'], finished['log_level'], finished['result']) == \
                ('task_finished', 'debug', nothing), nothing

    def test_runs_that_did_something_are_info(self):
        # None and a list can't be summarized; an empty dict and False don't say nothing was done
        for something in (3, {'synced': 0, 'failed': 1}, 'done', None, [0], {}, False):
            finished = self.finish(something)
            assert (finished['event'], finished['log_level']) == ('task_finished', 'info'), something

    def test_stuck_lock_escalates(self):
        locked = TaskLockedException('unable to acquire lock notifications-lock')
        runs = LOCKED_ESCALATE + 2 * LOCKED_REPEAT
        lines = [self.finish(exception=locked) for _ in range(runs)]

        assert {line['event'] for line in lines} == {'task_skipped_locked'}
        assert [line['consecutive_skips'] for line in lines] == list(range(1, runs + 1))
        levels = [line['log_level'] for line in lines]
        assert levels[:LOCKED_ESCALATE] == ['warning'] * (LOCKED_ESCALATE - 1) + ['error']
        # then an error every LOCKED_REPEAT skips, and nothing above debug in between
        assert [skips for skips, level in enumerate(levels, start=1) if level == 'error'] == \
            [LOCKED_ESCALATE, LOCKED_ESCALATE + LOCKED_REPEAT, LOCKED_ESCALATE + 2 * LOCKED_REPEAT]
        assert set(levels[LOCKED_ESCALATE:]) == {'debug', 'error'}

    def test_a_run_resets_the_skips(self):
        locked = TaskLockedException('locked')
        other = self.task('sync_open511_queue')

        for _ in range(LOCKED_ESCALATE - 1):
            self.finish(exception=locked)
            self.finish(exception=locked, task=other)

        # this task ran (even if it failed); the other is still locked out
        self.finish(exception=ValueError('bad data'))
        assert self.finish(exception=locked)['consecutive_skips'] == 1
        assert self.finish({'emails_sent': 0})['event'] == 'task_finished'
        assert self.finish(exception=locked)['consecutive_skips'] == 1

        skipped = self.finish(exception=locked, task=other)
        assert (skipped['log_level'], skipped['consecutive_skips']) == ('error', LOCKED_ESCALATE)

    def test_huey_duplicates_dropped(self):
        drop = DropHueyDuplicates()
        record = logging.LogRecord('huey', logging.ERROR, __file__, 1, 'Unhandled exception in task %s.', ('x',), None)
        assert not drop.filter(record)
        record = logging.LogRecord('huey', logging.WARNING, __file__, 1, 'Task %s was revoked, not executing', ('x',), None)
        assert drop.filter(record)


class TestNotificationContext(NotificationTestCase):
    @override_settings(EMAIL_BACKEND='django.core.mail.backends.locmem.EmailBackend')
    def test_emails_carry_the_saving_request(self):
        with structlog.contextvars.bound_contextvars(request_id='request-1', correlation_id='action-1',
                                                     user_id=self.approver.pk, source='api'):
            self.make_event(severity='Major', user=self.approver)

        queued = QueuedEventNotification.objects.get()
        assert queued.log_context == {'request_id': 'request-1', 'correlation_id': 'action-1',
                                      'user_id': self.approver.pk}

        with capture() as logs:
            assert tasks.send_queued_event_notifications() == 1

        [sent] = events(logs, 'notification_emails_sent')
        assert (sent['request_id'], sent['correlation_id'], sent['sent']) == ('request-1', 'action-1', 1)
        assert sent['event_uuid'] == str(queued.event_uuid)
        assert '@gov.bc.ca' not in str(logs)  # no addresses

    @override_settings(EMAIL_BACKEND='django.core.mail.backends.locmem.EmailBackend')
    def test_refused_address_not_logged(self):
        self.make_event(severity='Major', user=self.approver)
        refused = smtplib.SMTPRecipientsRefused({'jane.doe@gov.bc.ca': (550, b'5.1.1 <jane.doe@gov.bc.ca> unknown')})

        with capture() as logs, patch('apps.events.tasks.EmailMultiAlternatives.send', side_effect=refused):
            tasks.send_queued_event_notifications()

        [failed, *_] = events(logs, 'notification_email_failed')
        assert (failed['log_level'], failed['error_type'], failed['refused']) == ('error', 'SMTPRecipientsRefused', 1)
        assert 'exc_info' not in failed
        assert 'jane.doe' not in str(logs)

    @override_settings(EMAIL_BACKEND='django.core.mail.backends.locmem.EmailBackend')
    def test_invalid_address_not_logged(self):
        self.make_event(severity='Major', user=self.approver)
        invalid = ValueError('Invalid address "Doe, Jane <jane.doe@gov.bc.ca>"')  # as sanitize_address raises

        with capture() as logs, patch('apps.events.tasks.EmailMultiAlternatives.send', side_effect=invalid):
            tasks.send_queued_event_notifications()

        [failed, *_] = events(logs, 'notification_email_failed')
        assert (failed['log_level'], failed['error_type']) == ('error', 'ValueError')
        assert 'exc_info' not in failed

    def skipped(self):
        ''' Send the queue; returns its notification_skipped lines '''

        with capture() as logs:
            assert tasks.send_queued_event_notifications() == 0
        assert not events(logs, 'notification_emails_sent')
        return events(logs, 'notification_skipped')

    def test_no_recipients_says_so(self):
        self.subscription.delete()
        with structlog.contextvars.bound_contextvars(request_id='request-1'):
            event = self.make_event(severity='Major', user=self.approver)

        [skipped] = self.skipped()
        assert (skipped['log_level'], skipped['reason'], skipped['request_id']) == \
            ('info', 'no_recipients', 'request-1')
        assert (skipped['event_id'], skipped['version'], skipped['kind']) == (event.id, event.version, 'new')
        assert skipped['event_uuid'] == str(event.uuid)

    def test_no_matching_subscriber_says_so(self):
        # subscribed to the event's area, but to no event types
        self.subscription.notification_types = []
        self.subscription.save()
        self.make_event(severity='Major', user=self.approver)

        with patch('apps.events.tasks.get_notification_subscriptions',
                   wraps=tasks.get_notification_subscriptions) as subscriptions:
            [skipped] = self.skipped()
        subscriptions.assert_called_once()
        assert (skipped['reason'], skipped['kind']) == ('no_recipients', 'new')

    def test_version_that_notifies_nobody_says_so(self):
        # published already cleared: nothing for DriveBC to show
        event = self.make_event(status='Inactive', user=self.approver)

        [skipped] = self.skipped()
        assert (skipped['log_level'], skipped['reason']) == ('info', 'not_notifiable')
        assert (skipped['event_id'], skipped['version']) == (event.id, event.version)
        assert 'kind' not in skipped

    def test_missing_event_and_service_area_say_so(self):
        gone = self.make_event(user=self.approver)
        Event.objects.filter(uuid=gone.uuid).delete()
        self.make_event(service_area=None, user=self.approver)

        missing, no_area = self.skipped()
        assert (missing['log_level'], missing['reason'], missing['event_uuid']) == \
            ('info', 'event_not_found', str(gone.uuid))
        assert 'event_id' not in missing
        assert (no_area['log_level'], no_area['reason']) == ('warning', 'no_service_area')

    def test_unbuildable_email_says_so(self):
        self.make_event(severity='Major', user=self.approver)

        with patch('apps.events.tasks.get_notification_event', return_value=None):
            [skipped] = self.skipped()
        assert (skipped['reason'], skipped['kind']) == ('invalid_data', 'new')

    def test_kill_switch_says_so(self):
        self.make_event(severity='Major', user=self.approver)

        with patch('apps.events.tasks._is_notification_disabled', return_value=True):
            [skipped] = self.skipped()
        assert skipped['reason'] == 'notifications_disabled'

    @override_settings(EMAIL_BACKEND='django.core.mail.backends.locmem.EmailBackend')
    def test_sent_versions_are_not_skipped(self):
        self.make_event(severity='Major', user=self.approver)

        with capture() as logs:
            assert tasks.send_queued_event_notifications() == 1
        assert not events(logs, 'notification_skipped')

    @override_settings(EMAIL_BACKEND='django.core.mail.backends.locmem.EmailBackend')
    def test_smtp_down_names_the_service_without_a_traceback(self):
        event = self.make_event(severity='Major', user=self.approver)
        refused = ConnectionRefusedError(111, 'Connection refused')

        with capture() as logs, patch('django.core.mail.backends.locmem.EmailBackend.open', side_effect=refused):
            assert tasks.send_queued_event_notifications() == 0

        [retry] = events(logs, 'notifications_failed_will_retry')
        assert (retry['log_level'], retry['category'], retry['service']) == ('error', 'external', 'smtp')
        assert (retry['event_id'], retry['version'], retry['kind']) == (event.id, event.version, 'new')
        assert retry['error_type'] == 'ConnectionRefusedError'
        assert 'exc_info' not in retry
        assert not events(logs, 'notification_skipped')  # it's still queued
        assert QueuedEventNotification.objects.filter(event_uuid=event.uuid).exists()

    @override_settings(EMAIL_BACKEND='django.core.mail.backends.locmem.EmailBackend')
    def test_every_send_failing_gives_the_smtp_error(self):
        self.make_event(severity='Major', user=self.approver)
        down = smtplib.SMTPServerDisconnected('Connection unexpectedly closed')

        with capture() as logs, patch('apps.events.tasks.EmailMultiAlternatives.send', side_effect=down):
            tasks.send_queued_event_notifications()

        [retry] = events(logs, 'notifications_failed_will_retry')
        assert (retry['service'], retry['error_type']) == ('smtp', 'SMTPServerDisconnected')
        assert 'exc_info' not in retry

    @override_settings(EMAIL_BACKEND='django.core.mail.backends.locmem.EmailBackend')
    def test_smtp_staying_down_is_an_error_at_first_then_hourly(self):
        event = self.make_event(severity='Major', user=self.approver)
        refused = ConnectionRefusedError(111, 'Connection refused')

        def retry_after(minutes, tried_at=None):
            ''' The retry line of a version queued `minutes` ago and last tried at minute `tried_at` '''

            # half a minute more, so the test can't straddle a whole minute
            created = datetime.now(timezone.utc) - timedelta(minutes=minutes, seconds=30)
            tried_at = max(minutes - 1, 0) if tried_at is None else tried_at
            QueuedEventNotification.objects.update(
                created=created, last_updated=created + timedelta(minutes=tried_at, seconds=30))
            with capture() as logs, patch('django.core.mail.backends.locmem.EmailBackend.open', side_effect=refused):
                assert tasks.send_queued_event_notifications() == 0

            [retry] = events(logs, 'notifications_failed_will_retry')
            assert (retry['waiting_min'], retry['error_type'], retry['event_id']) == \
                (minutes, 'ConnectionRefusedError', event.id)
            assert 'exc_info' not in retry
            return retry['log_level']

        assert [retry_after(minutes) for minutes in (0, 1, tasks.RETRY_ESCALATE - 1)] == ['error'] * 3
        assert [retry_after(minutes) for minutes in (tasks.RETRY_ESCALATE, 30, 59, 61, 119)] == ['debug'] * 5
        assert [retry_after(minutes) for minutes in (60, 120, 23 * 60)] == ['error'] * 3
        # a slow run steps over the hour's minute, and the first attempt after it is the error
        assert [retry_after(61, tried_at=59), retry_after(62, tried_at=61)] == ['error', 'debug']
        assert [retry_after(127, tried_at=113), retry_after(134, tried_at=127)] == ['error', 'debug']
        # still queued, as old as it was, and last tried just now
        requeued = QueuedEventNotification.objects.get()
        assert requeued.created < datetime.now(timezone.utc) - timedelta(hours=2)
        assert requeued.last_updated > datetime.now(timezone.utc) - timedelta(minutes=1)

    @override_settings(EMAIL_BACKEND='django.core.mail.backends.locmem.EmailBackend')
    def test_dropped_version_is_an_error_whatever_the_minute(self):
        self.make_event(severity='Major', user=self.approver)
        QueuedEventNotification.objects.update(
            created=datetime.now(timezone.utc) - tasks.QUEUE_RETRY_LIMIT - timedelta(minutes=7))

        with capture() as logs:
            assert tasks.send_queued_event_notifications() == 0

        [dropped] = events(logs, 'notifications_dropped')
        assert dropped['log_level'] == 'error'
        assert not events(logs, 'notifications_failed_will_retry')

    def test_unexpected_errors_keep_their_traceback(self):
        event = self.make_event(severity='Major', user=self.approver)

        with capture() as logs, patch('apps.events.tasks.get_notification_event', side_effect=KeyError('bad data')):
            tasks.send_queued_event_notifications()

        [failed] = events(logs, 'notifications_failed')
        assert (failed['log_level'], failed['exc_info'], failed['event_id']) == ('error', True, event.id)
        assert not QueuedEventNotification.objects.exists()


class TestSqlLogging(SimpleTestCase):
    def test_sql_only_when_asked(self):
        assert build_logging('DEBUG')['loggers']['django.db.backends']['level'] == 'INFO'
        assert build_logging('DEBUG', sql=True)['loggers']['django.db.backends']['level'] == 'DEBUG'
        assert build_logging('INFO', sql=True)['loggers']['django.db.backends']['level'] == 'INFO'
