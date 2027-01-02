import re

from django import template
from django.conf import settings

register = template.Library()

LOCAL_HOST = re.compile(r'((.+\.)?localhost|127\.0\.0\.1)(:\d+)?')


@register.simple_tag(takes_context=True)
def environment_name(context):
    """ Label for the environment badge, as in the frontend's EnvBadge; empty in production. """

    if LOCAL_HOST.fullmatch(context['request'].get_host()):
        return 'local'
    return settings.ENVIRONMENT if settings.ENVIRONMENT in ('dev', 'test', 'uat') else ''


@register.simple_tag
def frontend_url():
    """ Root of the frontend, which is on another port in local development. """

    return settings.FRONTEND_BASE_URL
