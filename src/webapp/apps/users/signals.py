'''
Sign in, sign out and account changes in the log (category auth).

Users are identified by user_id and user_guid (the IDIR or BCeID GUID), never
by name or email.  The GUID is kept in the session at sign in, so every later
request's lines carry it (apps.shared.request_logging).
'''

import structlog
from allauth.account.signals import user_logged_in, user_signed_up
from allauth.socialaccount.signals import social_account_added, social_account_removed
from django.contrib.auth.signals import user_logged_out, user_login_failed

from apps.shared.request_logging import USER_GUID_SESSION_KEY, get_user_agent, hash_session_key
from config.adapter import get_oidc_claims

logger = structlog.get_logger(__name__)


def get_social_account(user):
    accounts = list(user.socialaccount_set.all()) if user and user.pk else []
    return accounts[0] if accounts else None


def get_user_guid(account):
    ''' The IDIR or BCeID GUID, or Keycloak's subject without one '''

    if account is None:
        return None

    claims = get_oidc_claims(account)
    return claims.get('idir_user_guid') or claims.get('bceid_user_guid') or account.uid


def on_logged_in(sender, request, user, sociallogin=None, **kwargs):
    # the account signed in with, not just the first: a user can have both
    # an IDIR and a BCeID account
    account = sociallogin.account if sociallogin else get_social_account(user)
    user_guid = get_user_guid(account)

    context = {'user_id': user.pk}
    if request is not None and hasattr(request, 'session'):
        if user_guid:
            request.session[USER_GUID_SESSION_KEY] = user_guid
            context['user_guid'] = user_guid
        context['session_id'] = hash_session_key(request.session.session_key)

    # the rest of the request's lines are the user's too; outside a request
    # (e.g. a test's force_login) nothing would clear them
    if 'request_id' in structlog.contextvars.get_contextvars():
        structlog.contextvars.bind_contextvars(**context)

    logger.info('user_logged_in', category='auth', provider=account.provider if account else 'local',
                user_agent=get_user_agent(request), **context)


def on_logged_out(sender, request, user, **kwargs):
    logger.info('user_logged_out', category='auth', logged_out_user_id=getattr(user, 'pk', None))


def on_login_failed(sender, credentials, request=None, **kwargs):
    # credentials hold the username, a personal detail: not logged
    logger.warning('user_login_failed', category='auth', user_agent=get_user_agent(request))


def on_signed_up(sender, request, user, sociallogin=None, **kwargs):
    logger.info('user_signed_up', category='auth', new_user_id=user.pk,
                provider=sociallogin.account.provider if sociallogin else 'local')


def on_social_account_added(sender, request, sociallogin, **kwargs):
    logger.info('social_account_linked', category='auth', linked_user_id=sociallogin.user.pk,
                provider=sociallogin.account.provider)


def on_social_account_removed(sender, request, socialaccount, **kwargs):
    logger.info('social_account_unlinked', category='auth', unlinked_user_id=socialaccount.user_id,
                provider=socialaccount.provider)


def connect():
    # allauth's user_logged_in, which names the social account used; every
    # sign in, the Django admin's included, goes through allauth
    user_logged_in.connect(on_logged_in, dispatch_uid='log-user-logged-in')
    user_logged_out.connect(on_logged_out, dispatch_uid='log-user-logged-out')
    user_login_failed.connect(on_login_failed, dispatch_uid='log-user-login-failed')
    user_signed_up.connect(on_signed_up, dispatch_uid='log-user-signed-up')
    social_account_added.connect(on_social_account_added, dispatch_uid='log-social-account-added')
    social_account_removed.connect(on_social_account_removed, dispatch_uid='log-social-account-removed')
