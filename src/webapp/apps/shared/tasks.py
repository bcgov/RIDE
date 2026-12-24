'''
Huey tasks in the log (category task): when each starts, what it did and when
it stopped, or why it failed.

Every line logged while a task runs carries its task_id and task_name.  Huey's
consumer finds this module (it imports every app's tasks.py), so the hooks
only run in the tasks deployment.

Most runs of the tasks scheduled every minute find nothing to do, so their
task_started and task_finished lines are at DEBUG; a run that did something
finishes at INFO.  A task skipped because its last run still holds the lock is
a warning, and an error once it keeps happening: the lock is probably stuck.
'''

import logging
import threading
import time
from collections import Counter

import structlog
from huey.contrib.djhuey import HUEY
from huey.exceptions import TaskLockedException

logger = structlog.get_logger(__name__)

SUMMARY_TYPES = (int, float, str, bool)

# A lock still held this many runs in a row is probably left over, e.g. from a
# worker killed mid-task: say so at ERROR, then again every LOCKED_REPEAT skips
LOCKED_ESCALATE = 5
LOCKED_REPEAT = 15

# consecutive locked skips by task name; the workers are threads
locked_skips = Counter()
locked_skips_lock = threading.Lock()


def summarize(value):
    ''' A task's return value, when it's small: e.g. how many emails it sent '''

    if isinstance(value, SUMMARY_TYPES):
        return value
    if isinstance(value, dict) and len(value) <= 10 and all(isinstance(v, SUMMARY_TYPES) for v in value.values()):
        return value
    return None


def did_nothing(result):
    ''' Whether a task's summarized result says it found nothing to do, e.g. {'emails_sent': 0} '''

    if isinstance(result, dict):
        return bool(result) and not any(result.values())
    return not isinstance(result, bool) and result == 0


def count_locked_skip(name):
    ''' Count one more skip in a row for the task; returns how many so far '''

    with locked_skips_lock:
        locked_skips[name] += 1
        return locked_skips[name]


def reset_locked_skips(name):
    with locked_skips_lock:
        locked_skips.pop(name, None)


def locked_skip_level(skips):
    ''' WARNING for the first few skips in a row, then ERROR now and again with DEBUG in between '''

    if skips < LOCKED_ESCALATE:
        return logging.WARNING
    if (skips - LOCKED_ESCALATE) % LOCKED_REPEAT == 0:
        return logging.ERROR
    return logging.DEBUG


@HUEY.pre_execute(name='log-task-started')
def log_task_started(task):
    structlog.contextvars.clear_contextvars()
    structlog.contextvars.bind_contextvars(source='task', task_id=task.id, task_name=task.name)
    task._log_started = time.monotonic()
    logger.debug('task_started', category='task', retries=task.retries)


@HUEY.post_execute(name='log-task-finished')
def log_task_finished(task, task_value, exception):
    started = getattr(task, '_log_started', None)
    details = {'category': 'task'}
    if started is not None:
        details['duration_ms'] = round((time.monotonic() - started) * 1000, 1)

    try:
        if isinstance(exception, TaskLockedException):
            # the last run hasn't finished, or left its lock behind
            skips = count_locked_skip(task.name)
            logger.log(locked_skip_level(skips), 'task_skipped_locked', consecutive_skips=skips, **details)
            return

        reset_locked_skips(task.name)

        if exception is None:
            result = summarize(task_value)
            if result is not None:
                details['result'] = result
            # INFO too when the result can't be summarized: it may have done something
            level = logging.DEBUG if did_nothing(result) else logging.INFO
            logger.log(level, 'task_finished', **details)

        else:
            logger.error('task_failed', retries_left=task.retries, exc_info=exception, **details)

    finally:
        structlog.contextvars.clear_contextvars()
