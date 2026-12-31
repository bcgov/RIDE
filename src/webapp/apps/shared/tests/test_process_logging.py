import io
import json
import logging
import logging.config
import os
import subprocess
import sys
import tempfile
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import structlog
from django.conf import settings
from django.core.management import CommandError
from django.core.management.sql import emit_post_migrate_signal
from django.db import DEFAULT_DB_ALIAS
from django.test import SimpleTestCase, TestCase

from apps.shared.migration_logging import log_migrations
from apps.shared.tests.utils import capture, events
from config import logging as log_config
from config.logging import (
    REDACTED, CommandLog, build_logging, detached_from_container, exit_on_failure, log_process_failures,
    log_uncaught,
)

MANAGE = Path(log_config.__file__).resolve().parent.parent / 'manage.py'
UNIQUE_EMAIL = 'duplicate key value\nDETAIL:  Key (email)=(jane.doe@gov.bc.ca) already exists.'

logger = structlog.get_logger(__name__)


def stdout_at(device, inode):
    return SimpleNamespace(st_dev=device, st_ino=inode)


class ContainerStdout:
    ''' A file standing in for the container's stdout, which isn't the test run's '''

    def setUp(self):
        super().setUp()
        self.folder = tempfile.TemporaryDirectory()
        self.addCleanup(self.folder.cleanup)
        self.path = os.path.join(self.folder.name, 'stdout')
        Path(self.path).touch()

        for patcher in (patch.object(log_config, 'CONTAINER_STDOUT', self.path),
                        patch.dict(os.environ, {'LOG_TO_CONTAINER': 'true', 'LOG_FORMAT': 'json'})):
            patcher.start()
            self.addCleanup(patcher.stop)

    def container_lines(self):
        return [json.loads(line) for line in Path(self.path).read_text().splitlines()]


class TestDetachedFromContainer(SimpleTestCase):
    def detached(self, ours, containers, switch='true'):
        real_stat = os.stat

        def stat(path, *args, **kwargs):
            if path != log_config.CONTAINER_STDOUT:
                return real_stat(path, *args, **kwargs)
            if isinstance(containers, Exception):
                raise containers
            return containers

        fstat = {'side_effect': ours} if isinstance(ours, Exception) else {'return_value': ours}
        with patch.dict(os.environ, {'LOG_TO_CONTAINER': switch}), \
                patch.object(os, 'stat', stat), patch.object(os, 'fstat', **fstat) as looked:
            result = detached_from_container()
        if looked.called:
            looked.assert_called_once_with(1)
        return result

    def test_the_containers_own_stdout(self):
        # PID 1, and gunicorn, Huey and the start scripts' commands after it
        assert self.detached(stdout_at(12, 4051), stdout_at(12, 4051)) is False

    def test_another_stdout(self):
        # oc exec and oc rsh: another pipe or terminal
        assert self.detached(stdout_at(12, 9000), stdout_at(12, 4051)) is True
        assert self.detached(stdout_at(25, 4051), stdout_at(12, 4051)) is True

    def test_nothing_to_compare_with(self):
        # not Linux, or PID 1 belongs to someone else
        assert self.detached(stdout_at(12, 9000), FileNotFoundError()) is False
        assert self.detached(stdout_at(12, 9000), PermissionError()) is False

    def test_no_stdout(self):
        assert self.detached(OSError('Bad file descriptor'), stdout_at(12, 4051)) is False

    def test_switch_is_for_the_copy_only(self):
        # stdout is still someone else's, and still left to the command
        for switch in ('false', 'False', '0', 'no'):
            assert self.detached(stdout_at(12, 9000), stdout_at(12, 4051), switch=switch) is True, switch


class TestCopiesToContainer(ContainerStdout, SimpleTestCase):
    def test_by_default(self):
        assert log_config.copies_to_container() is True

    def test_switched_off(self):
        for switch in ('false', 'False', '0', 'no'):
            with patch.dict(os.environ, {'LOG_TO_CONTAINER': switch}):
                assert log_config.copies_to_container() is False, switch

    def test_cannot_be_written(self):
        with patch.object(log_config, 'CONTAINER_STDOUT', self.folder.name):
            assert log_config.copies_to_container() is False


class TestContainerHandler(ContainerStdout, SimpleTestCase):
    def test_added_when_stdout_is_elsewhere(self):
        config = build_logging('INFO', 'console')

        assert config['handlers']['container']['filename'] == self.path
        # JSON for the pod's log, whatever the terminal gets
        assert config['handlers']['container']['formatter'] == 'json'
        assert config['handlers']['stdout']['formatter'] == 'structured'
        for logger_config in (config['root'], config['loggers']['huey'], config['loggers']['gunicorn.error']):
            assert logger_config['handlers'] == ['stdout', 'container']
        assert config['loggers']['django']['handlers'] == []

    def test_stdout_left_to_the_command_when_it_is_elsewhere(self):
        # the terminal, a file or a pipe: the command's output goes there, its log lines to stderr
        assert build_logging('INFO')['handlers']['stdout']['stream'] == 'ext://sys.stderr'

        # the copy can't be written, and the stream is still the operator's
        with patch.object(log_config, 'CONTAINER_STDOUT', self.folder.name):
            assert build_logging('INFO')['handlers']['stdout']['stream'] == 'ext://sys.stderr'

    def test_not_added_on_the_containers_stdout(self):
        with patch.object(log_config, 'detached_from_container', return_value=False):
            config = build_logging('INFO')

        assert list(config['handlers']) == ['stdout']
        assert config['handlers']['stdout']['stream'] == 'ext://sys.stdout'
        assert config['root']['handlers'] == ['stdout']
        assert config['loggers']['huey']['handlers'] == ['stdout']

    def test_command_that_prints_logs_to_stderr_on_the_containers_stdout_too(self):
        # manage.py dumpdata as what the container was started for: stdout is
        # the container's, and still the command's own output
        with patch.object(log_config, 'detached_from_container', return_value=False), \
                patch.object(log_config, 'stdout_is_output', True):
            config = build_logging('INFO')

        # no copy: stderr is the container's log already
        assert list(config['handlers']) == ['stdout']
        assert config['handlers']['stdout']['stream'] == 'ext://sys.stderr'

    def test_leave_stdout_to_command(self):
        with patch.object(log_config, 'stdout_is_output', False), \
                patch.object(log_config, 'detached_from_container', return_value=False):
            assert log_config.logs_to_stderr() is False
            log_config.leave_stdout_to_command()
            assert log_config.logs_to_stderr() is True

    def test_not_added_when_switched_off(self):
        with patch.dict(os.environ, {'LOG_TO_CONTAINER': 'false'}):
            config = build_logging('INFO')

        assert list(config['handlers']) == ['stdout']
        # only the copy is off: stdout is still the command's
        assert config['handlers']['stdout']['stream'] == 'ext://sys.stderr'

    def test_not_added_when_it_cannot_be_written(self):
        # there to look at, but not to open: a folder here, another user's pipe in a pod
        with patch.object(log_config, 'CONTAINER_STDOUT', self.folder.name):
            config = build_logging('INFO')

        assert list(config['handlers']) == ['stdout']
        assert config['root']['handlers'] == ['stdout']

    def test_lines_copied_as_json(self):
        terminal = io.StringIO()
        config = build_logging('INFO', 'console')
        config['handlers']['stdout']['stream'] = terminal

        # as when a process starts, without the filters the last dictConfig left
        for name, logger_config in config['loggers'].items():
            if 'filters' in logger_config:
                logging.getLogger(name).filters.clear()
        logging.config.dictConfig(config)
        self.addCleanup(logging.config.dictConfig, settings.LOGGING)

        logger.info('record_deleted', category='audit', source='command', model='events.event', object_id='7')
        logging.getLogger('huey.consumer').warning('Huey consumer started with %s %s', 1, 'thread')
        try:
            raise ValueError(UNIQUE_EMAIL)
        except ValueError:
            logging.getLogger('apps.events').exception('Could not save')

        audit, huey, failed = self.container_lines()
        assert audit['event'] == 'record_deleted'
        assert audit['category'] == 'audit'
        assert audit['source'] == 'command'
        assert audit['level'] == 'info'
        assert audit['logger'] == __name__
        assert audit['object_id'] == '7'
        assert huey['event'] == 'Huey consumer started with 1 thread'
        assert huey['logger'] == 'huey.consumer'
        assert f'Key (email)=({REDACTED}) already exists.' in failed['exception']
        assert 'jane' not in Path(self.path).read_text()

        # the terminal still gets its own format
        printed = terminal.getvalue()
        assert 'record_deleted' in printed
        assert 'Could not save' in printed
        assert not printed.lstrip().startswith('{')


class TestProcessFailed(ContainerStdout, SimpleTestCase):
    def setUp(self):
        super().setUp()
        self.addCleanup(structlog.contextvars.clear_contextvars)

    def streams(self, error, detached=False):
        ''' What the hook prints for an uncaught `error`, on stdout and on stderr '''

        stdout, stderr = io.StringIO(), io.StringIO()
        try:
            raise error
        except BaseException:
            with redirect_stdout(stdout), redirect_stderr(stderr), \
                    patch.object(log_config, 'detached_from_container', return_value=detached):
                log_uncaught(*sys.exc_info())
        return stdout.getvalue(), stderr.getvalue()

    def hooked(self, error):
        ''' What a process on the container's stdout prints there '''

        stdout, stderr = self.streams(error)
        assert stderr == ''
        return stdout

    def test_one_json_line(self):
        printed = self.hooked(ValueError("invalid literal for int() with base 10: 'abc'"))

        assert printed.count('\n') == 1
        assert printed.endswith('\n')
        line = json.loads(printed)
        assert line['event'] == 'process_failed'
        assert line['level'] == 'critical'
        assert line['category'] == 'app'
        assert line['component'] == log_config.COMPONENT
        assert line['logger'] == 'config.logging'
        assert line['timestamp'].endswith('Z')
        assert line['exception'].startswith('Traceback (most recent call last):')
        assert line['exception'].endswith("ValueError: invalid literal for int() with base 10: 'abc'")
        assert list(line)[:5] == ['timestamp', 'level', 'event', 'logger', 'category']

    def test_traceback_scrubbed(self):
        printed = self.hooked(ValueError(UNIQUE_EMAIL))

        assert f'Key (email)=({REDACTED}) already exists.' in json.loads(printed)['exception']
        assert 'jane' not in printed

    def test_carries_the_command(self):
        with structlog.contextvars.bound_contextvars(command='migrate'):
            line = json.loads(self.hooked(ValueError('boom')))

        assert line['command'] == 'migrate'

    def test_copied_to_the_container(self):
        stdout, stderr = self.streams(ValueError('boom'), detached=True)

        assert Path(self.path).read_text() == stderr
        assert [line['event'] for line in self.container_lines()] == ['process_failed']
        # the command's own output, and nothing else
        assert stdout == ''

    def test_not_copied_on_the_containers_stdout(self):
        self.hooked(ValueError('boom'))

        assert Path(self.path).read_text() == ''

    def test_not_copied_when_switched_off(self):
        with patch.dict(os.environ, {'LOG_TO_CONTAINER': 'false'}):
            stdout, stderr = self.streams(ValueError('boom'), detached=True)

        assert json.loads(stderr)['event'] == 'process_failed'
        assert stdout == ''
        assert Path(self.path).read_text() == ''

    def test_container_that_cannot_be_written(self):
        with patch.object(log_config, 'CONTAINER_STDOUT', self.folder.name):
            stdout, stderr = self.streams(ValueError('boom'), detached=True)

        assert json.loads(stderr)['event'] == 'process_failed'
        assert stdout == ''

    def test_console_format_keeps_the_traceback(self):
        with patch.dict(os.environ, {'LOG_FORMAT': 'console'}), patch.object(sys, '__excepthook__') as default:
            printed = self.hooked(ValueError('boom'))

        assert printed == ''
        assert default.call_args.args[0] is ValueError

    def test_interactive_prompt_keeps_the_traceback(self):
        # manage.py shell: each mistake typed at the prompt comes to the hook,
        # and the process carries on
        with patch.object(sys, 'ps1', '>>> ', create=True), patch.object(sys, '__excepthook__') as default:
            stdout, stderr = self.streams(ValueError('boom'), detached=True)

        assert stdout == stderr == ''
        assert Path(self.path).read_text() == ''
        assert default.call_args.args[0] is ValueError

    def test_interrupt_left_alone(self):
        with patch.object(sys, '__excepthook__') as default:
            printed = self.hooked(KeyboardInterrupt())

        assert printed == ''
        assert default.call_args.args[0] is KeyboardInterrupt

    def test_installed_as_the_excepthook(self):
        with patch.object(sys, 'excepthook'):
            log_process_failures()

            assert sys.excepthook is log_uncaught


class TestExitOnFailure(ContainerStdout, SimpleTestCase):
    def guarded(self, error, status=1):
        printed = io.StringIO()
        with redirect_stdout(printed), patch.object(log_config, 'detached_from_container', return_value=False):
            with exit_on_failure(status):
                if error is not None:
                    raise error
        return printed.getvalue()

    def test_logs_then_exits(self):
        printed = io.StringIO()
        with redirect_stdout(printed), self.assertRaises(SystemExit) as exited:
            with patch.object(log_config, 'detached_from_container', return_value=False), exit_on_failure(3):
                raise ValueError(UNIQUE_EMAIL)

        assert exited.exception.code == 3
        assert printed.getvalue().count('\n') == 1
        line = json.loads(printed.getvalue())
        assert line['event'] == 'process_failed'
        assert line['level'] == 'critical'
        assert 'ValueError' in line['exception']
        assert 'jane' not in line['exception']
        # starts at the caller's line
        assert 'in exit_on_failure' not in line['exception']
        assert 'in test_logs_then_exits' in line['exception']

    def test_exits_with_1_by_default(self):
        with redirect_stdout(io.StringIO()), self.assertRaises(SystemExit) as exited:
            with patch.object(log_config, 'detached_from_container', return_value=False), exit_on_failure():
                raise ValueError('boom')

        assert exited.exception.code == 1

    def test_nothing_without_a_failure(self):
        assert self.guarded(None) == ''

    def test_syntax_error_passes(self):
        # gunicorn --reload keeps the worker until the file is fixed
        with self.assertRaises(SyntaxError):
            self.guarded(SyntaxError('invalid syntax'))

    def test_exit_passes(self):
        with self.assertRaises(SystemExit) as exited:
            self.guarded(SystemExit(4))

        assert exited.exception.code == 4

    def test_console_format_raises(self):
        with patch.dict(os.environ, {'LOG_FORMAT': 'console'}), self.assertRaises(ValueError):
            self.guarded(ValueError('boom'))


class TestCommandLog(SimpleTestCase):
    def setUp(self):
        structlog.contextvars.clear_contextvars()
        self.addCleanup(structlog.contextvars.clear_contextvars)

    def errors_logged(self, enabled):
        # under tests nothing below CRITICAL is written
        manage = logging.getLogger('manage')
        manage.setLevel(logging.ERROR if enabled else logging.CRITICAL)
        self.addCleanup(manage.setLevel, logging.NOTSET)

    def test_started_and_finished(self):
        with capture() as logs:
            with CommandLog(['manage.py', 'update_tlids']) as log:
                log.started()
                logger.info('tlids_updated', count=3)

        assert [line['event'] for line in logs] == ['command_started', 'tlids_updated', 'command_finished']
        assert {line['command'] for line in logs} == {'update_tlids'}
        started, _, finished = logs
        assert started['category'] == finished['category'] == 'command'
        assert started['log_level'] == finished['log_level'] == 'info'
        assert 'duration_ms' not in started
        assert isinstance(finished['duration_ms'], float)
        assert finished['duration_ms'] >= 0

    def test_arguments_never_logged(self):
        argv = ['manage.py', 'createsuperuser', '--noinput', '--username', 'jdoe', '--email', 'jane.doe@gov.bc.ca']
        with capture() as logs:
            with CommandLog(argv) as log:
                log.started()

        assert structlog.contextvars.get_contextvars() == {'command': 'createsuperuser'}
        assert 'jane' not in str(logs)
        assert 'jdoe' not in str(logs)

    def test_error_message_never_logged(self):
        # it quotes the arguments
        with capture() as logs, self.assertRaises(SystemExit):
            with CommandLog(['manage.py', 'changepassword', 'jdoe']) as log:
                log.started()
                try:
                    raise CommandError("user 'jdoe' does not exist")
                except CommandError as error:
                    sys.exit(error.returncode)

        failed, = events(logs, 'command_failed')
        assert failed['error_type'] == 'CommandError'
        assert 'jdoe' not in str(logs)

    def test_command_error_raised_with_traceback_option(self):
        # --traceback: Django raises the error and doesn't exit in its place
        with capture() as logs, patch.object(sys, '__excepthook__') as default, \
                self.assertRaises(SystemExit) as exited:
            with CommandLog(['manage.py', 'changepassword', 'jdoe', '--traceback']) as log:
                log.started()
                raise CommandError("user 'jdoe' does not exist", returncode=3)

        failed, = events(logs, 'command_failed')
        assert (failed['log_level'], failed['error_type'], failed['exit_code']) == ('error', 'CommandError', 3)
        assert 'exc_info' not in failed
        assert 'jdoe' not in str(logs)
        # the operator still gets the traceback they asked for, and the status
        assert default.call_args.args[0] is CommandError
        assert exited.exception.code == 3

    def test_name_that_is_not_a_command_is_unbound(self):
        # something typed where the command goes, which Django answers with
        # "Unknown command" and an exit
        with capture() as logs, self.assertRaises(SystemExit):
            with CommandLog(['manage.py', 'jdoe']) as log:
                log.started(known=False)
                try:
                    raise KeyError('jdoe')
                except KeyError:
                    sys.exit(1)

        assert [line['event'] for line in logs] == ['command_started', 'command_failed']
        assert logs[1]['error_type'] == 'KeyError'
        assert 'jdoe' not in str(logs)

    def test_only_a_name_is_bound(self):
        # an option, or something typed where the command goes
        for argv in (['manage.py'], ['manage.py', '--version'], ['manage.py', 'jane.doe@gov.bc.ca']):
            CommandLog(argv)

            assert structlog.contextvars.get_contextvars() == {}, argv

    def test_started_once(self):
        with capture() as logs:
            with CommandLog(['manage.py', 'help']) as log:
                log.started()
                log.started()

        assert len(events(logs, 'command_started')) == 1

    def test_exit_without_an_error_is_finished(self):
        for code in (0, None):
            with capture() as logs, self.assertRaises(SystemExit):
                with CommandLog(['manage.py', 'runserver']) as log:
                    log.started()
                    sys.exit(code)

            assert [line['event'] for line in logs] == ['command_started', 'command_finished'], code

    def test_command_error(self):
        with capture() as logs, self.assertRaises(SystemExit) as exited:
            with CommandLog(['manage.py', 'migrate']) as log:
                log.started()
                # as BaseCommand.run_from_argv does
                try:
                    raise CommandError('Conflicting migrations detected')
                except CommandError as error:
                    sys.exit(error.returncode)

        assert exited.exception.code == 1
        failed, = events(logs, 'command_failed')
        assert failed['log_level'] == 'error'
        assert failed['category'] == 'command'
        assert failed['command'] == 'migrate'
        assert failed['exit_code'] == 1
        assert failed['duration_ms'] >= 0
        # the kind of error, without its message or traceback
        assert failed['error_type'] == 'CommandError'
        assert 'exc_info' not in failed
        assert 'Conflicting' not in str(failed)
        assert events(logs, 'command_finished') == []

    def test_exit_with_a_status(self):
        for code, logged in ((2, 2), ('usage: manage.py event ID', 1)):
            with capture() as logs, self.assertRaises(SystemExit):
                with CommandLog(['manage.py', 'event']) as log:
                    log.started()
                    sys.exit(code)

            failed, = events(logs, 'command_failed')
            assert failed['exit_code'] == logged
            # no error behind it: the status may be the command's answer to a question
            assert failed['log_level'] == 'warning'
            assert 'exc_info' not in failed
            assert 'error_type' not in failed
            assert 'usage' not in str(failed)

    def test_autoreload_restart_is_finished(self):
        # runserver's child exits with 3 after a file changes, and is started again
        with patch.dict(os.environ, {'RUN_MAIN': 'true'}), capture() as logs, self.assertRaises(SystemExit):
            with CommandLog(['manage.py', 'runserver']) as log:
                log.started()
                sys.exit(3)

        started, finished = logs
        assert finished['event'] == 'command_finished'
        assert finished['log_level'] == 'info'
        assert finished['reloading'] is True
        assert finished['duration_ms'] >= 0
        assert 'exit_code' not in finished

    def test_exit_3_elsewhere_is_a_failure(self):
        environment = {name: value for name, value in os.environ.items() if name != 'RUN_MAIN'}
        with patch.dict(os.environ, environment, clear=True), capture() as logs, self.assertRaises(SystemExit):
            with CommandLog(['manage.py', 'update_tlids']) as log:
                log.started()
                sys.exit(3)

        failed, = events(logs, 'command_failed')
        assert failed['exit_code'] == 3
        assert 'reloading' not in failed

    def test_exception_logged_once(self):
        self.errors_logged(True)
        error = RuntimeError('boom')

        # exits as an uncaught exception does, and the excepthook has nothing to repeat
        with capture() as logs, self.assertRaises(SystemExit) as exited:
            with CommandLog(['manage.py', 'update_tlids']) as log:
                log.started()
                raise error

        assert exited.exception.code == 1
        failed, = events(logs, 'command_failed')
        assert failed['exc_info'] is error
        assert failed['log_level'] == 'error'
        assert 'exit_code' not in failed
        assert failed['duration_ms'] >= 0

    def test_exception_left_to_the_excepthook_when_errors_are_not_logged(self):
        self.errors_logged(False)

        with capture(), self.assertRaises(RuntimeError):
            with CommandLog(['manage.py', 'update_tlids']) as log:
                log.started()
                raise RuntimeError('boom')

    def test_interrupt_is_logged_and_passes(self):
        self.errors_logged(True)

        with capture() as logs, self.assertRaises(KeyboardInterrupt):
            with CommandLog(['manage.py', 'update_tlids']) as log:
                log.started()
                raise KeyboardInterrupt

        assert len(events(logs, 'command_failed')) == 1

    def test_nothing_when_django_never_got_to_the_command(self):
        # the settings failed: logging isn't set up, and process_failed says why
        with capture() as logs, self.assertRaises(ValueError):
            with CommandLog(['manage.py', 'migrate']):
                raise ValueError("invalid literal for int() with base 10: 'abc'")

        assert logs == []


class TestManage(SimpleTestCase):
    ''' manage.py itself, in a process of its own '''

    def manage(self, *args, **env):
        env = {**os.environ, 'LOG_LEVEL': 'INFO', 'LOG_FORMAT': 'json', 'LOG_TO_CONTAINER': 'false', **env}
        return subprocess.run([sys.executable, str(MANAGE), *args], cwd=MANAGE.parent, env=env,
                              capture_output=True, text=True, timeout=120)

    def logged(self, result, stream=None):
        '''
        The log lines of a run.  Which stream they're on depends on where the
        tests run: stderr when stdout isn't the container's (a pipe, in a
        container), stdout where there's no container to compare with
        '''

        text = getattr(result, stream) if stream else result.stdout + result.stderr
        return [json.loads(line) for line in text.splitlines() if line.startswith('{')]

    def test_settings_that_fail(self):
        result = self.manage('check', DB_PORT='abc')

        assert result.returncode == 1
        # one line, and no traceback of Python's beside it
        output = (result.stdout + result.stderr).splitlines()
        assert [text for text in output if not text.startswith('{')] == []
        line, = self.logged(result)
        assert line['event'] == 'process_failed'
        assert line['level'] == 'critical'
        assert line['command'] == 'check'
        assert "ValueError: invalid literal for int() with base 10: 'abc'" in line['exception']

    def test_command(self):
        result = self.manage('check')

        assert result.returncode == 0, result.stdout + result.stderr
        started, finished = self.logged(result)
        assert started['event'] == 'command_started'
        assert finished['event'] == 'command_finished'
        assert started['command'] == finished['command'] == 'check'
        assert started['category'] == finished['category'] == 'command'
        assert started['logger'] == 'manage'
        assert finished['duration_ms'] >= 0

    def test_command_that_fails(self):
        result = self.manage('check', '--tag', 'no-such-tag')

        assert result.returncode == 1
        started, failed = self.logged(result)
        assert started['event'] == 'command_started'
        assert failed['event'] == 'command_failed'
        assert failed['level'] == 'error'
        assert failed['exit_code'] == 1
        assert failed['command'] == 'check'
        assert failed['error_type'] == 'CommandError'
        # Django says which tag on stderr; the log doesn't repeat what was typed
        assert 'exception' not in failed
        assert 'no-such-tag' not in str(self.logged(result))
        assert 'no-such-tag' in result.stderr

    def test_name_that_is_not_a_command(self):
        result = self.manage('jdoe_typed')

        assert result.returncode == 1
        started, failed = self.logged(result)
        assert started['event'] == 'command_started'
        assert failed['event'] == 'command_failed'
        assert failed['error_type'] == 'KeyError'
        assert 'command' not in started
        assert 'command' not in failed
        assert 'jdoe_typed' not in str(self.logged(result))

    def test_exit_status_as_an_answer(self):
        result = self.manage('shell', '-c', 'import sys; sys.exit(1)')

        assert result.returncode == 1
        started, failed = self.logged(result)
        assert failed['event'] == 'command_failed'
        assert failed['level'] == 'warning'
        assert failed['exit_code'] == 1
        assert 'error_type' not in failed

    def by_hand(self, *args, copy='true'):
        '''
        As with oc exec: stdout is the test's pipe, not the container's, which
        a file stands in for.  The run, and what was copied to that file
        '''

        container = tempfile.NamedTemporaryFile()
        self.addCleanup(container.close)
        code = ('import sys; from config import logging; logging.CONTAINER_STDOUT = sys.argv.pop(1); '
                'sys.argv[0] = "manage.py"; import manage; manage.main()')
        env = {**os.environ, 'LOG_LEVEL': 'INFO', 'LOG_FORMAT': 'json', 'LOG_TO_CONTAINER': copy}

        result = subprocess.run([sys.executable, '-c', code, container.name, *args], cwd=MANAGE.parent, env=env,
                                capture_output=True, text=True, timeout=120)
        return result, [json.loads(line) for line in Path(container.name).read_text().splitlines()]

    def test_run_by_hand_leaves_stdout_to_the_command(self):
        result, copied = self.by_hand('check')

        assert result.returncode == 0, result.stdout + result.stderr
        assert result.stdout == 'System check identified no issues (0 silenced).\n'
        assert [line['event'] for line in self.logged(result, 'stderr')] == ['command_started', 'command_finished']
        assert copied == self.logged(result, 'stderr')

    def as_the_containers_command(self, *args, **env):
        ''' As with docker compose run or a Job: the run's stdout is the container's '''

        code = ('import sys; from config import logging; logging.CONTAINER_STDOUT = "/proc/self/fd/1"; '
                'sys.argv[0] = "manage.py"; import manage; manage.main()')
        env = {**os.environ, 'LOG_LEVEL': 'INFO', 'LOG_FORMAT': 'json', 'LOG_TO_CONTAINER': 'true', **env}
        return subprocess.run([sys.executable, '-c', code, *args], cwd=MANAGE.parent, env=env,
                              capture_output=True, text=True, timeout=120)

    def test_command_the_container_runs_keeps_its_stdout_too(self):
        # manage.py dumpdata > file: the file holds the dump and nothing else
        result = self.as_the_containers_command('check')

        assert result.returncode == 0, result.stdout + result.stderr
        assert result.stdout == 'System check identified no issues (0 silenced).\n'
        assert [line['event'] for line in self.logged(result, 'stderr')] == ['command_started', 'command_finished']

    def test_failed_start_of_a_command_the_container_runs(self):
        result = self.as_the_containers_command('check', DB_PORT='abc')

        assert result.returncode == 1
        assert result.stdout == ''
        line, = self.logged(result, 'stderr')
        assert line['event'] == 'process_failed'

    def test_run_by_hand_without_the_copy(self):
        # LOG_TO_CONTAINER=false keeps the lines out of the pod's log, and
        # still out of the command's output
        result, copied = self.by_hand('check', copy='false')

        assert result.returncode == 0, result.stdout + result.stderr
        assert result.stdout == 'System check identified no issues (0 silenced).\n'
        assert [line['event'] for line in self.logged(result, 'stderr')] == ['command_started', 'command_finished']
        assert copied == []

    def test_tests_keep_their_lines_out_of_the_containers_log(self):
        # LOG_TO_CONTAINER= as .env.example has it is the same as leaving it out
        code = ('import os, sys; sys.argv = ["manage.py", "test", "--help"]; import manage\n'
                'try:\n    manage.main()\nexcept SystemExit:\n    pass\n'
                'print("copy=" + os.environ["LOG_TO_CONTAINER"])')

        for value, expected in (('', 'false'), (None, 'false'), ('true', 'true'), ('false', 'false')):
            env = {**os.environ, 'LOG_LEVEL': 'INFO', 'LOG_FORMAT': 'json'}
            env.pop('LOG_TO_CONTAINER', None)
            if value is not None:
                env['LOG_TO_CONTAINER'] = value
            result = subprocess.run([sys.executable, '-c', code], cwd=MANAGE.parent, env=env,
                                    capture_output=True, text=True, timeout=120)

            assert result.stdout.splitlines()[-1] == f'copy={expected}', (value, result.stdout[-300:], result.stderr[-300:])

    def test_unknown_level(self):
        result = self.manage('check', LOG_LEVEL='verbose')

        assert result.returncode == 1
        line, = self.logged(result)
        assert line['event'] == 'process_failed'
        assert 'LOG_LEVEL is not a logging level: VERBOSE' in line['exception']


def migration(app_label, name):
    return SimpleNamespace(app_label=app_label, name=name)


class TestMigrationsApplied(TestCase):
    def test_one_line_for_a_run(self):
        plan = [(migration('events', '0042_event_detour'), False), (migration('users', '0017_user_title'), False)]

        # as migrate does at its end, to every app
        with capture() as logs:
            emit_post_migrate_signal(verbosity=0, interactive=False, db=DEFAULT_DB_ALIAS, plan=plan)

        [line] = events(logs, 'migrations_applied')
        assert line['migrations'] == ['events.0042_event_detour', 'users.0017_user_title']
        assert line['category'] == 'command'
        assert line['log_level'] == 'info'
        assert 'reverted' not in line

    def test_migrations_taken_back(self):
        plan = [(migration('events', '0042_event_detour'), True), (migration('events', '0041_event_lanes'), True),
                (migration('users', '0017_user_title'), False)]

        with capture() as logs:
            log_migrations(sender=None, plan=plan)

        [line] = logs
        assert line['event'] == 'migrations_applied'
        assert line['migrations'] == ['users.0017_user_title']
        assert line['reverted'] == ['events.0042_event_detour', 'events.0041_event_lanes']

    def test_nothing_when_there_was_nothing_to_do(self):
        with capture() as logs:
            emit_post_migrate_signal(verbosity=0, interactive=False, db=DEFAULT_DB_ALIAS, plan=[])
            # flush sends the signal without a plan
            emit_post_migrate_signal(verbosity=0, interactive=False, db=DEFAULT_DB_ALIAS)

        assert events(logs, 'migrations_applied') == []
