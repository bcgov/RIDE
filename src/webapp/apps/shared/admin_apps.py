from django.contrib.admin.apps import AdminConfig


class RideAdminConfig(AdminConfig):
    ''' django.contrib.admin with RideAdminSite, which logs every change '''

    default_site = 'apps.shared.admin_site.RideAdminSite'
