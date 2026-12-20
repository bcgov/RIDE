#!/usr/bin/env python
"""Django's command-line utility for administrative tasks."""
import os
import sys

from config.logging import SERVICE_COMMANDS, CommandLog, leave_stdout_to_command, log_process_failures


def main():
    """Run administrative tasks."""
    os.environ.setdefault('DJANGO_SETTINGS_MODULE', 'config.settings')

    try:
        from django.conf import settings
        from django.core.management import ManagementUtility, execute_from_command_line, get_commands
    except ImportError as exc:
        raise ImportError(
            "Couldn't import Django. Are you sure it's installed and "
            "available on your PYTHONPATH environment variable? Did you "
            "forget to activate a virtual environment?"
        ) from exc

    if sys.argv[1:2] == ['test']:
        # Left as it was: the tests bind and check the log context themselves,
        # and what they log is no business of the pod's log.  Empty counts
        # as not set: .env.example leaves it that way
        if not os.environ.get('LOG_TO_CONTAINER'):
            os.environ['LOG_TO_CONTAINER'] = 'false'
        execute_from_command_line(sys.argv)
        return

    # A service's stdout is the log.  Any other command's is what it prints
    # (dumpdata > file), so its log lines go to stderr
    if sys.argv[1:2] not in [[name] for name in SERVICE_COMMANDS]:
        leave_stdout_to_command()

    # A start that fails (bad settings, say) is one JSON line, not a traceback
    log_process_failures()
    log = CommandLog(sys.argv)

    class LoggedCommands(ManagementUtility):
        def fetch_command(self, subcommand):
            # Django has set logging up by now, unless the settings failed.
            # A name it doesn't know was typed where the command goes
            if settings.configured:
                log.started(known=subcommand in get_commands())
            return super().fetch_command(subcommand)

    with log:
        LoggedCommands(sys.argv).execute()


if __name__ == '__main__':
    main()
