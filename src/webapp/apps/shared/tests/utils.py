from contextlib import contextmanager

import structlog
from structlog.testing import capture_logs

from config.logging import add_component, drop_skipped


@contextmanager
def capture():
    ''' Capture structlog events with their bound context (request_id etc.) '''

    with capture_logs(processors=[structlog.contextvars.merge_contextvars, drop_skipped, add_component]) as logs:
        yield logs


def events(logs, name):
    return [log for log in logs if log['event'] == name]
