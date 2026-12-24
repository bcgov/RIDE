'''
Carry who and what caused queued work into the task that does it.

A row queued while a user saves an event keeps that request's ids; the task
sending its emails or syncing it to Open511 a minute later binds them again,
so its lines share the user's request_id and correlation_id.

When the work is done inside another request instead (an admin syncing the
Open511 queue by hand), the lines stay that request's and that user's, and
the row's ids are bound as origin_request_id, origin_correlation_id,
origin_user_id and origin_user_guid.
'''

from contextlib import contextmanager

import structlog

CARRIED_KEYS = ('request_id', 'correlation_id', 'user_id', 'user_guid')
STORED_KEYS = (*CARRIED_KEYS, 'origin_task_id')  # what snapshot() writes


def snapshot():
    ''' The current context's ids, to store with a queued row '''

    context = structlog.contextvars.get_contextvars()
    carried = {key: context[key] for key in CARRIED_KEYS if context.get(key) is not None}
    if context.get('task_id'):
        carried['origin_task_id'] = context['task_id']
    return carried


@contextmanager
def restored(carried, **extra):
    '''
    Bind a queued row's ids (and extra) for the work done for it.  Inside a
    request they are bound as origin_*, leaving the request's own ids alone.

    Only the ids snapshot() stores are bound.  The row is data, and can be
    edited in the admin: anything else in it, or a value that isn't a dict,
    is left out, so the log context never stops the work the row is for.
    '''

    stored = carried if isinstance(carried, dict) else {}
    carried = {key: stored[key] for key in STORED_KEYS if stored.get(key) is not None}
    if 'request_id' in structlog.contextvars.get_contextvars():
        carried = {f'origin_{key}' if key in CARRIED_KEYS else key: value for key, value in carried.items()}

    with structlog.contextvars.bound_contextvars(**{**carried, **extra}):
        yield
