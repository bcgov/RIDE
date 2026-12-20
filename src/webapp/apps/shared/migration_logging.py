'''
Which migrations a run of `migrate` applied, as one log line.  The start
scripts run it with --verbosity 0, which keeps Django's plain text out of the
pod's log, so this is the record of what a start did to the database.
'''

import structlog

logger = structlog.get_logger(__name__)


def log_migrations(plan=None, **kwargs):
    '''
    post_migrate: migrations_applied with the migrations of the run's plan,
    and the ones it took back as `reverted`.  Nothing when there was nothing
    to do.  `flush` sends the signal without a plan.  Django passes the
    sender and the rest by keyword
    '''

    if not plan:
        return

    details = {'migrations': [f'{migration.app_label}.{migration.name}' for migration, backwards in plan
                              if not backwards]}
    reverted = [f'{migration.app_label}.{migration.name}' for migration, backwards in plan if backwards]
    if reverted:
        details['reverted'] = reverted
    logger.info('migrations_applied', category='command', **details)
