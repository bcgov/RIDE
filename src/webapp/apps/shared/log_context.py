'''
Carry who and what caused queued work into the task that does it.

A row queued while a user saves an event keeps that request's ids; the task
sending its emails or syncing it to Open511 a minute later binds them again,
so its lines share the user's request_id and correlation_id.
'''

from contextlib import contextmanager

import structlog

CARRIED_KEYS = ('request_id', 'correlation_id', 'user_id', 'user_guid')


def snapshot():
    ''' The current context's ids, to store with a queued row '''

    context = structlog.contextvars.get_contextvars()
    carried = {key: context[key] for key in CARRIED_KEYS if context.get(key) is not None}
    if context.get('task_id'):
        carried['origin_task_id'] = context['task_id']
    return carried


@contextmanager
def restored(carried, **extra):
    ''' Bind a queued row's ids (and extra) for the work done for it '''

    with structlog.contextvars.bound_contextvars(**(carried or {}), **extra):
        yield
