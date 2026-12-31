import structlog
from allauth.socialaccount import app_settings
from allauth.socialaccount.adapter import DefaultSocialAccountAdapter
from allauth.account.adapter import DefaultAccountAdapter
from allauth.socialaccount.models import SocialAccount
from django.contrib.auth.signals import user_logged_in
from django.conf import settings
import requests
from django.http import HttpResponseRedirect

from apps.shared import http
from apps.shared.request_logging import get_user_agent
from apps.users.models import RIDEUser

logger = structlog.get_logger(__name__)


class RideAdapter(DefaultAccountAdapter):
    def get_logout_redirect_url(self, request):
        token = request.session.get('id_token')
        url = f'{settings.KEYCLOAK_URL}/protocol/openid-connect/logout?post_logout_redirect_uri={settings.FRONTEND_BASE_URL}&id_token_hint={token}'
        return url

    def respond_user_inactive(self, request, user):
        logger.warning('login_denied_inactive', category='auth', denied_user_id=user.pk)
        return HttpResponseRedirect(settings.FRONTEND_BASE_URL + '?inactive=true')


def get_oidc_claims(sociallogin_or_account):
    """Return userinfo claims or legacy flat allauth extra_data."""
    account = getattr(sociallogin_or_account, 'account', sociallogin_or_account)
    extra_data = account.extra_data or {}

    if 'userinfo' in extra_data:
        return extra_data.get('userinfo') or {}

    return extra_data


class RideSocialAdapter(DefaultSocialAccountAdapter):
    def get_requests_session(self):
        '''
        The session allauth makes its own calls with: Keycloak's OpenID
        configuration, the token exchange, userinfo and signing keys.  They
        are logged like RIDE's other calls to services, so a sign in that
        fails because Keycloak is down or answering errors says so.
        '''

        session = super().get_requests_session()
        send = session.request

        def request(method, url, **kwargs):
            # allauth's timeout, which http.call's longer default would replace
            kwargs.setdefault('timeout', app_settings.REQUESTS_TIMEOUT)
            return http.call('keycloak', str(method).upper(), lambda url, **kwargs: send(method, url, **kwargs),
                             url, **kwargs)

        # get(), post() and the rest all go through request()
        session.request = request
        return session

    def on_authentication_error(self, request, provider, error=None, exception=None, extra_context=None):
        # e.g. Keycloak refused the code or was unreachable
        logger.error('social_login_failed', category='auth', provider=getattr(provider, 'id', provider),
                     error=error, user_agent=get_user_agent(request), exc_info=exception)
        return super().on_authentication_error(request, provider, error=error, exception=exception,
                                               extra_context=extra_context)

    def pre_social_login(self, request, sociallogin):
        """
        Overridden hook to lookup import DIT users by idir_username or bceid_username
        """
        social_data = get_oidc_claims(sociallogin)
        isIdir = social_data['identity_provider'] == 'azureidir'
        username = 'idir__' + social_data['idir_username'] \
            if isIdir else 'bceid__' + social_data['bceid_username']

        ride_user = RIDEUser.objects.filter(username__iexact=username).first()

        # No existing DIT user, do nothing
        if not ride_user:
            return

        # User already linked, do nothing
        if SocialAccount.objects.filter(
            provider=sociallogin.account.provider,
            uid=sociallogin.account.uid,
        ).exclude(user=ride_user).exists():
            return

        # DBC22-8107: linking keeps the existing user's details, so fill in any
        # that are blank from the provider's.  The name is filled in as a whole,
        # as one field may already hold the full name.
        if not ride_user.get_full_name():
            ride_user.first_name = sociallogin.user.first_name
            ride_user.last_name = sociallogin.user.last_name
        if not ride_user.email:
            ride_user.email = sociallogin.user.email

        # Link imported DIT user to social account; this saves the user
        sociallogin.connect(request, ride_user)

    def populate_user(self, request, sociallogin, data):
        user = super().populate_user(request, sociallogin, data)

        social_data = get_oidc_claims(sociallogin)
        identity_provider = social_data.get('identity_provider')
        given_name = (social_data.get('given_name') or '').strip()
        family_name = (social_data.get('family_name') or '').strip()
        display_name = (social_data.get('display_name') or social_data.get('name') or '').strip()

        # DBC22-5775
        # BCeID can send the full name in given_name while family_name is blank.
        # Normalize so UI displays "First Last" instead of "First Last Last".
        if identity_provider == 'bceidboth' and not family_name:
            source_name = given_name or display_name
            name_parts = source_name.split()
            if len(name_parts) > 1:
                user.first_name = name_parts[0]
                user.last_name = ' '.join(name_parts[1:])
            elif source_name:
                user.first_name = source_name
                user.last_name = ''

        return user

def store_id_token(sender, **kwargs):
    user = kwargs.get('user')
    request = kwargs.get('request')
    account = user.socialaccount_set.first()

    if account:
        token = account.socialtoken_set.first()

        res = http.call(
            'keycloak', 'POST', requests.post,
            f'{settings.KEYCLOAK_URL}/protocol/openid-connect/token',
            data={
                'grant_type': 'refresh_token',
                'client_id': settings.KEYCLOAK_CLIENT_ID,
                'client_secret': settings.KEYCLOAK_SECRET,
                'refresh_token': token.token_secret,
            }
        )
        data = res.json()
        token.token = data.get('access_token')
        token.token_secret = data.get('refresh_token')
        token.save()
        request.session['id_token'] = data.get('id_token')


user_logged_in.connect(store_id_token, weak=False)