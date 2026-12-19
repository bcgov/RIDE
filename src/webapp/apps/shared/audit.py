'''
Audit log: who created, changed or deleted which record, however it was done
(RIDE's API, Django admin, a task or a management command).

Lines are action only: the model and the record's id, never field values, so
no personal details reach the logs.  The acting user, request and source come
from the bound log context (apps.shared.request_logging, apps.shared.tasks);
outside a request or task the source is `command`.

Signals don't fire for QuerySet.update() or bulk_create()/bulk_update(); code
doing those for a user calls audit() itself.
'''

import structlog
from django.apps import apps
from django.db.models.signals import m2m_changed, post_delete, post_save

from .models import VersionedModel

logger = structlog.get_logger('audit')

# Models whose changes are logged, and whether to log saves that aren't
# inserts.  Queues, sessions, tokens and the email log are left out.
AUDITED_MODELS = {
    'events.event': True,
    'events.note': True,
    'events.trafficimpact': True,
    'events.condition': True,
    'organizations.organization': True,
    'organizations.servicearea': True,
    'segments.route': True,
    'segments.segment': True,
    'segments.chainup': True,
    'shared.sitesettings': True,
    'users.rideuser': True,
    'users.request': True,
    'users.emailsubscription': True,
    'auth.group': True,
    'socialaccount.socialaccount': False,  # updated at each sign in
}

# Many to many fields: who belongs to which organization, groups and
# permissions (admin, approver)
AUDITED_RELATIONS = [
    ('users.rideuser', 'organizations'),
    ('users.rideuser', 'groups'),
    ('users.rideuser', 'user_permissions'),
    ('organizations.organization', 'service_areas'),
    ('users.emailsubscription', 'notification_areas'),
]

# A save touching only these is bookkeeping, not a change by anyone
IGNORED_UPDATE_FIELDS = {
    'users.rideuser': {'last_login'},
}


def model_label(model):
    return model._meta.label_lower


def audit(action, model, object_ids, **extra):
    '''
    Log record_<action> for each object id.  `action` is created, updated or
    deleted; `extra` is for ids only (version, count), never field values.
    '''

    context = structlog.contextvars.get_contextvars()
    for object_id in object_ids:
        logger.info(
            f'record_{action}',
            category='audit',
            source=context.get('source', 'command'),
            model=model_label(model),
            object_id=str(object_id),
            **extra,
        )


def audit_bulk(action, model, count):
    ''' For QuerySet.update(), delete() and bulk_*(), which skip the signals '''

    logger.info(
        f'records_{action}',
        category='audit',
        source=structlog.contextvars.get_contextvars().get('source', 'command'),
        model=model_label(model),
        count=count,
    )


def on_save(sender, instance, created, update_fields=None, **kwargs):
    label = model_label(sender)

    if isinstance(instance, VersionedModel):
        # every change inserts a version; saves with force_update only fill
        # derived fields (e.g. an event's TLIDs)
        if not created:
            return
        action = 'deleted' if instance.deleted else 'created' if instance.version == 0 else 'updated'
        audit(action, sender, [instance.id], version=instance.version)
        return

    if not created:
        if not AUDITED_MODELS[label]:
            return
        if update_fields and set(update_fields) <= IGNORED_UPDATE_FIELDS.get(label, set()):
            return

    action = 'created' if created else 'deleted' if getattr(instance, 'deleted', False) is True else 'updated'
    audit(action, sender, [instance.pk])


def on_delete(sender, instance, **kwargs):
    # a real delete, e.g. Django admin's delete selected; versioned models
    # are otherwise soft deleted (on_save)
    if isinstance(instance, VersionedModel):
        audit('deleted', sender, [instance.id], version=instance.version)
    else:
        audit('deleted', sender, [instance.pk])


def on_relation_changed(sender, instance, action, reverse, model, pk_set, **kwargs):
    if action not in ('post_add', 'post_remove', 'post_clear'):
        return

    owner, field = sender._audit_relation
    if reverse:
        # e.g. organization.users.add(user): logged from the user's side
        object_ids, related_ids = sorted(pk_set or []), [instance.pk]
    else:
        object_ids, related_ids = [instance.pk], sorted(pk_set or [])

    context = structlog.contextvars.get_contextvars()
    for object_id in object_ids:
        logger.info(
            'relation_changed',
            category='audit',
            source=context.get('source', 'command'),
            model=model_label(owner),
            object_id=str(object_id),
            field=field,
            change=action.removeprefix('post_'),
            related_ids=[str(pk) for pk in related_ids],
        )


def connect():
    '''
    Connect the receivers, for the listed models only: a receiver for every
    model would stop Django deleting rows in bulk (e.g. clean_email_logs)
    '''

    for label in AUDITED_MODELS:
        model = apps.get_model(label)
        post_save.connect(on_save, sender=model, dispatch_uid=f'audit-save-{label}')
        post_delete.connect(on_delete, sender=model, dispatch_uid=f'audit-delete-{label}')

    for label, field in AUDITED_RELATIONS:
        model = apps.get_model(label)
        through = getattr(model, field).through
        through._audit_relation = (model, field)
        m2m_changed.connect(on_relation_changed, sender=through, dispatch_uid=f'audit-m2m-{label}-{field}')
