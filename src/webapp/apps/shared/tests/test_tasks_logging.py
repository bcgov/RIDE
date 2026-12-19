import logging
import smtplib
from types import SimpleNamespace
from unittest.mock import Mock, patch

import requests
import structlog
from django.test import SimpleTestCase, override_settings
from huey.contrib.djhuey import HUEY
from huey.exceptions import TaskLockedException

from apps.events import tasks
from apps.events.models import QueuedEventNotification
from apps.events.tests.notification_utils import NotificationTestCase
from apps.shared import http
from apps.shared.tasks import log_task_finished, log_task_started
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

    def test_server_error(self):
        with capture() as logs:
            http.call('open511', 'POST', Mock(return_value=Mock(status_code=503)), self.url, timeout=5)

        [line] = events(logs, 'external_request')
        assert (line['log_level'], line['status_code']) == ('warning', 503)

    def test_timeout(self):
        error = requests.Timeout(f'Read timed out. (url: {self.url})')

        with capture() as logs, self.assertRaises(requests.Timeout):
            http.call('keycloak', 'POST', Mock(side_effect=error), self.url)

        [line] = events(logs, 'external_request_failed')
        assert (line['log_level'], line['service'], line['error_type']) == ('error', 'keycloak', 'Timeout')
        assert 'secret-key' not in str(logs)


class TestHueyHooks(SimpleTestCase):
    def task(self):
        return SimpleNamespace(id='task-1', name='send_queued_event_notifications_task', retries=0)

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
        assert (inside['task_name'], inside['source']) == ('send_queued_event_notifications_task', 'task')
        assert finished['event'] == 'task_finished'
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
        assert events(logs, 'task_skipped_locked')[0]['log_level'] == 'warning'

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


class TestSqlLogging(SimpleTestCase):
    def test_sql_only_when_asked(self):
        assert build_logging('DEBUG')['loggers']['django.db.backends']['level'] == 'INFO'
        assert build_logging('DEBUG', sql=True)['loggers']['django.db.backends']['level'] == 'DEBUG'
        assert build_logging('INFO', sql=True)['loggers']['django.db.backends']['level'] == 'INFO'
