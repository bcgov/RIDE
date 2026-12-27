from config.adapter import get_oidc_claims


def get_social_account(user):
    # prefetch_related makes .all() use the cache, .first() does not
    accounts = user.socialaccount_set.all()
    return accounts[0] if accounts else None


def get_social_username(user):
    ''' The user's IDIR or BCeID username, or '' without a social account '''

    social_account = get_social_account(user)
    if not social_account:
        return ''
    claims = get_oidc_claims(social_account)
    return claims.get('bceid_username') \
        if social_account.provider == 'bceid' \
        else claims.get('idir_username')
