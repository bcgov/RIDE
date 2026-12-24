'''
Django admin, with every add, change and delete in the audit log.

Changes to the models in apps.shared.audit.AUDITED_MODELS are logged by its
signals.  For every other model registered in admin (queues, the email log,
allauth's tables...), the ModelAdmin's own log methods log them, so nothing
done in admin is missed.  Lines have source admin and the admin's user_id
(apps.shared.request_logging), and the model and object id only: never the
object's name or the change message, which can hold personal details.
'''

import structlog
from django.contrib import admin
from django.http import HttpResponseRedirect

from .audit import AUDITED_MODELS, audit, model_label

logger = structlog.get_logger('audit')


class AuditedModelAdmin:
    ''' Mixed into every ModelAdmin registered with RideAdminSite '''

    def _audit(self, action, objects):
        # the signals log listed models, except updates to those listed
        # without them (e.g. a SocialAccount moved to another user)
        label = model_label(self.model)
        if label not in AUDITED_MODELS or (action == 'updated' and not AUDITED_MODELS[label]):
            audit(action, self.model, [obj.pk for obj in objects])

    def log_addition(self, request, obj, message):
        entry = super().log_addition(request, obj, message)
        self._audit('created', [obj])
        return entry

    def log_change(self, request, obj, message):
        entry = super().log_change(request, obj, message)
        self._audit('updated', [obj])
        return entry

    # Not log_deletion: Django 5.1+ calls it from log_deletions when it's
    # overridden, which would log each deletion twice
    def log_deletions(self, request, queryset):
        # the delete page and delete selected; called before the rows are deleted
        entries = super().log_deletions(request, queryset)
        self._audit('deleted', queryset)
        return entries

    def response_action(self, request, queryset):
        # e.g. "Rebuild polygons": this line says it ran.  Its name and how
        # many rows were ticked are on every line of the request, this one
        # included, as admin_action and admin_action_selected
        # (apps.shared.request_logging)
        response = super().response_action(request, queryset)

        # None: no action was chosen or no row ticked, and nothing was called.
        # An action that returns nothing has run, and Django redirects to the
        # list; one that returns its own response, e.g. an export's file, has
        # run too.  Django's delete selected is the exception: it answers with
        # a page, to confirm or to say it cannot delete, until it has deleted
        action = request.POST.get('action')
        if action and response is not None and (
                action != 'delete_selected' or isinstance(response, HttpResponseRedirect)):
            logger.info('admin_action', category='audit', source='admin', model=model_label(self.model),
                        select_across=request.POST.get('select_across') == '1')
        return response


class RideAdminSite(admin.AdminSite):
    def register(self, model_or_iterable, admin_class=None, **options):
        admin_class = admin_class or admin.ModelAdmin
        if not issubclass(admin_class, AuditedModelAdmin):
            admin_class = type(admin_class.__name__, (AuditedModelAdmin, admin_class),
                               {'__module__': admin_class.__module__})
        return super().register(model_or_iterable, admin_class, **options)
