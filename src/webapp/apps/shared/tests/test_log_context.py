import structlog
from django.test import SimpleTestCase
from structlog.contextvars import bind_contextvars, bound_contextvars, clear_contextvars, get_contextvars

from apps.shared import log_context
from .utils import capture

logger = structlog.get_logger(__name__)

# what a user's request stores with the row it queues
QUEUED = {'request_id': 'req-user', 'correlation_id': 'corr-user', 'user_id': 61, 'user_guid': 'GUID-USER'}


class TestRestored(SimpleTestCase):
    def setUp(self):
        clear_contextvars()
        self.addCleanup(clear_contextvars)

    def test_snapshot_keeps_the_ids_only(self):
        with bound_contextvars(source='api', ip='10.0.0.1', session_id='abc', **QUEUED):
            assert log_context.snapshot() == QUEUED

        with bound_contextvars(source='task', task_id='task-1', task_name='sync'):
            assert log_context.snapshot() == {'origin_task_id': 'task-1'}

    def test_in_a_task_the_lines_join_the_request(self):
        bind_contextvars(source='task', task_id='task-1', task_name='sync_open511_queue')

        with capture() as logs:
            with log_context.restored(QUEUED, event_id='RIDE-1'):
                logger.info('inside')
            logger.info('after')

        inside, after = logs
        assert {key: inside[key] for key in QUEUED} == QUEUED
        assert (inside['task_id'], inside['source'], inside['event_id']) == ('task-1', 'task', 'RIDE-1')
        assert not [key for key in inside if key.startswith('origin_')]
        assert not set(after) & {*QUEUED, 'event_id'}

    def test_in_a_request_the_lines_stay_the_requests(self):
        # e.g. an admin syncing the Open511 queue by hand
        request = {'request_id': 'req-admin', 'correlation_id': 'corr-admin', 'user_id': 59,
                   'user_guid': 'GUID-ADMIN'}
        bind_contextvars(source='admin', admin_action='sync_open511_queue_now', **request)

        with capture() as logs:
            with log_context.restored(QUEUED, event_id='RIDE-1'):
                logger.info('inside')
            logger.info('after')

        inside, after = logs
        assert {key: inside[key] for key in request} == request
        assert {key: inside[f'origin_{key}'] for key in QUEUED} == QUEUED
        assert (inside['admin_action'], inside['event_id']) == ('sync_open511_queue_now', 'RIDE-1')
        assert {key: after[key] for key in request} == request
        assert not [key for key in after if key.startswith('origin_')]
        assert 'event_id' not in after

    def test_request_without_a_user(self):
        # only the request's id decides; ids it doesn't have aren't filled in
        # from the row
        bind_contextvars(source='api', request_id='req-anonymous')

        with capture() as logs, log_context.restored(QUEUED):
            logger.info('inside')

        [inside] = logs
        assert inside['request_id'] == 'req-anonymous'
        assert 'user_id' not in inside
        assert 'correlation_id' not in inside
        assert inside['origin_user_id'] == 61

    def test_row_queued_by_a_task(self):
        carried = {'origin_task_id': 'task-0'}

        with capture() as logs:
            with log_context.restored(carried):
                logger.info('in a task')
            with bound_contextvars(request_id='req-admin'), log_context.restored(carried):
                logger.info('in a request')

        assert [log['origin_task_id'] for log in logs] == ['task-0', 'task-0']
        assert 'request_id' not in logs[0]
        assert logs[1]['request_id'] == 'req-admin'

    def test_row_without_ids(self):
        # rows queued before the ids were stored, or by a command
        for carried in (None, {}):
            with capture() as logs, log_context.restored(carried, event_id='RIDE-1'):
                logger.info('inside')

            assert logs[0]['event_id'] == 'RIDE-1'

        assert get_contextvars() == {}

    def test_only_the_stored_ids_are_bound(self):
        # the row can be edited in the admin: a key of the caller's own, or
        # anything else, never gets in the way of the work
        carried = {**QUEUED, 'event_id': 'RIDE-999', 'version': 7, 'event': 'renamed', 'note': 'by hand'}

        with capture() as logs, log_context.restored(carried, event_id='RIDE-1', version=2):
            logger.info('inside')

        [inside] = logs
        assert (inside['event'], inside['event_id'], inside['version']) == ('inside', 'RIDE-1', 2)
        assert inside['request_id'] == 'req-user'
        assert 'note' not in inside

    def test_row_that_is_not_a_dict(self):
        for carried in ([], ['request_id'], 'text', 5, True):
            with capture() as logs, log_context.restored(carried, event_id='RIDE-1'):
                logger.info('inside')

            assert logs[0]['event_id'] == 'RIDE-1', carried
            assert 'request_id' not in logs[0], carried

        assert get_contextvars() == {}

    def test_empty_ids_are_left_out(self):
        with capture() as logs, log_context.restored({'request_id': None, 'user_id': 61}):
            logger.info('inside')

        assert 'request_id' not in logs[0]
        assert logs[0]['user_id'] == 61
