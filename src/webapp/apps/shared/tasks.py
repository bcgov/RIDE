'''
Huey tasks in the log (category task): when each starts, what it did and when
it stopped, or why it failed.

Every line logged while a task runs carries its task_id and task_name.  Huey's
consumer finds this module (it imports every app's tasks.py), so the hooks
only run in the tasks deployment.
'''

import time

import structlog
from huey.contrib.djhuey import HUEY
from huey.exceptions import TaskLockedException

logger = structlog.get_logger(__name__)

SUMMARY_TYPES = (int, float, str, bool)


def summarize(value):
    ''' A task's return value, when it's small: e.g. how many emails it sent '''

    if isinstance(value, SUMMARY_TYPES):
        return value
    if isinstance(value, dict) and len(value) <= 10 and all(isinstance(v, SUMMARY_TYPES) for v in value.values()):
        return value
    return None


@HUEY.pre_execute(name='log-task-started')
def log_task_started(task):
    structlog.contextvars.clear_contextvars()
    structlog.contextvars.bind_contextvars(source='task', task_id=task.id, task_name=task.name)
    task._log_started = time.monotonic()
    logger.info('task_started', category='task', retries=task.retries)


@HUEY.post_execute(name='log-task-finished')
def log_task_finished(task, task_value, exception):
    started = getattr(task, '_log_started', None)
    details = {'category': 'task'}
    if started is not None:
        details['duration_ms'] = round((time.monotonic() - started) * 1000, 1)

    try:
        if exception is None:
            result = summarize(task_value)
            if result is not None:
                details['result'] = result
            logger.info('task_finished', **details)

        elif isinstance(exception, TaskLockedException):
            # the last run hasn't finished
            logger.warning('task_skipped_locked', **details)

        else:
            logger.error('task_failed', retries_left=task.retries, exc_info=exception, **details)

    finally:
        structlog.contextvars.clear_contextvars()
