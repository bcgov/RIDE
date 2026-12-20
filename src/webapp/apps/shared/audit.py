'''
Audit log: who created, changed or deleted which record, however it was done
(RIDE's API, Django admin, a task or a management command).

Lines are action only: the model and the record's id, never field values, so
no personal details reach the logs.  The acting user, request and source come
from the bound log context (apps.shared.request_logging, apps.shared.tasks);
outside a request or task the source is `command`.

Saves that mean more than an edit get a second, named line: an event approved,
cleared or reactivated (audit_event_changes), and a user deactivated,
reactivated, or given or losing staff or superuser.

Signals don't fire for QuerySet.update() or bulk_create()/bulk_update(); code
doing those to an audited model calls audit() or audit_bulk() itself: the
admin's actions, the API's chain up reassignment and the management commands
(which migrations call too).  Not the updates a save makes to its own earlier
versions (latest, latest_approved), which its own line covers.  The named
lines come from the signals only, so a QuerySet.update() of a user's flags or
an event's status logs none.
'''

import structlog
from django.apps import apps
from django.db import transaction
from django.db.models import Q
from django.db.models.signals import m2m_changed, post_delete, post_save, pre_save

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
    ('auth.group', 'permissions'),  # changes what every member may do
    ('organizations.organization', 'service_areas'),
    ('users.emailsubscription', 'notification_areas'),
]

# A save touching only these is bookkeeping, not a change by anyone
IGNORED_UPDATE_FIELDS = {
    'users.rideuser': {'last_login'},
}

# User flags that decide who can sign in and who can administer RIDE, with
# the lines logged when one is switched on and off
USER_FLAGS = {
    'is_active': ('user_reactivated', 'user_deactivated'),
    'is_staff': ('user_staff_granted', 'user_staff_revoked'),
    'is_superuser': ('user_superuser_granted', 'user_superuser_revoked'),
}


def model_label(model):
    return model._meta.label_lower


def audit_line(name, model, object_ids, **extra):
    '''
    Log `name` for each object id; `extra` is for ids only (version, count),
    never field values.
    '''

    context = structlog.contextvars.get_contextvars()
    for object_id in object_ids:
        logger.info(
            name,
            category='audit',
            source=context.get('source', 'command'),
            model=model_label(model),
            object_id=str(object_id),
            **extra,
        )


def audit(action, model, object_ids, **extra):
    ''' Log record_<action> for each object id: created, updated or deleted '''

    audit_line(f'record_{action}', model, object_ids, **extra)


def audit_bulk(action, model, count):
    ''' For QuerySet.update(), delete() and bulk_*(), which skip the signals.  Nothing when none changed '''

    if not count:
        return
    logger.info(
        f'records_{action}',
        category='audit',
        source=structlog.contextvars.get_contextvars().get('source', 'command'),
        model=model_label(model),
        count=count,
    )


def versioned_action(instance):
    ''' What a newly inserted version of a record did to it '''

    if instance.deleted:
        return 'deleted'
    return 'created' if instance.version == 0 else 'updated'


def saved_action(instance, created):
    ''' What saving a record that keeps no versions did to it '''

    if created:
        return 'created'
    return 'deleted' if getattr(instance, 'deleted', False) is True else 'updated'


def on_save(sender, instance, created, update_fields=None, **kwargs):
    label = model_label(sender)

    if isinstance(instance, VersionedModel):
        # every change inserts a version; saves with force_update only fill
        # derived fields (e.g. an event's TLIDs)
        if not created:
            return
        action = versioned_action(instance)
        audit(action, sender, [instance.id], version=instance.version)
        # not for a fixture: its versions load in any order, and comparing
        # one with whichever are already there names things that didn't happen
        if label == 'events.event' and action == 'updated' and not kwargs.get('raw'):
            audit_event_changes(sender, instance)
        return

    if not created:
        if not AUDITED_MODELS[label]:
            return
        if update_fields and set(update_fields) <= IGNORED_UPDATE_FIELDS.get(label, set()):
            return

    audit(saved_action(instance, created), sender, [instance.pk])
    if label == 'users.rideuser':
        audit_user_flags(sender, instance, created, update_fields)


def audit_event_changes(sender, instance):
    '''
    Name what an approved version of an event did.  event_approved: the
    version before it was waiting for approval.  That is usually an approver
    accepting the change, or turning down a request to clear; a version
    cleared at its end time over a pending change logs it too.  event_cleared
    and event_reactivated compare the status with the last approved version,
    the one that was published, so a clear that needs approval is logged when
    it's approved and not when it's asked for.
    '''

    if not instance.approved:
        return

    # the version before, and the last approved one when that isn't it
    earlier = list(sender.objects.filter(Q(version=instance.version - 1) | Q(approved=True),
                                         id=instance.id, version__lt=instance.version)
                   .order_by('-version').values('approved', 'status')[:2])
    if not earlier:
        return

    names = []
    if not earlier[0]['approved']:
        names.append('event_approved')

    # never approved before: compared with the version before
    published = next((version for version in earlier if version['approved']), earlier[0])
    if (published['status'], instance.status) == ('Active', 'Inactive'):
        names.append('event_cleared')
    elif (published['status'], instance.status) == ('Inactive', 'Active'):
        names.append('event_reactivated')

    for name in names:
        audit_line(name, sender, [instance.id], version=instance.version)


def remember_user_flags(sender, instance, update_fields=None, **kwargs):
    # the flags as stored, so on_save can tell which ones this save switches.
    # A fixture's user is compared the same way: the stored row doesn't depend
    # on the order rows load in
    instance._audit_flags = None
    if instance.pk and (update_fields is None or USER_FLAGS.keys() & set(update_fields)):
        instance._audit_flags = sender.objects.filter(pk=instance.pk).values(*USER_FLAGS).first()


def audit_user_flags(sender, instance, created, update_fields):
    if created:
        # a new staff or superuser is granted it; a new inactive user isn't
        # deactivated
        before = {'is_active': instance.is_active, 'is_staff': False, 'is_superuser': False}
    else:
        before = getattr(instance, '_audit_flags', None)
    if not before:
        return

    for flag, (switched_on, switched_off) in USER_FLAGS.items():
        if update_fields is not None and flag not in update_fields:
            continue  # not written by this save
        now = getattr(instance, flag)
        if now != before[flag]:
            audit_line(switched_on if now else switched_off, sender, [instance.pk])


def on_delete(sender, instance, **kwargs):
    # a real delete, e.g. Django admin's delete selected; versioned models
    # are otherwise soft deleted (on_save)
    if isinstance(instance, VersionedModel):
        audit('deleted', sender, [instance.id], version=instance.version)
    else:
        audit('deleted', sender, [instance.pk])


def related_ids_stored(through, instance, reverse, using, pk_set=None):
    '''
    The ids related to `instance` in an audited relation's table, as stored
    now; of `pk_set` only, when given.  One query for the ids, with no join.
    '''

    owner, field = through._audit_relation
    relation = owner._meta.get_field(field)
    ours, theirs = relation.m2m_field_name(), relation.m2m_reverse_field_name()
    if reverse:
        ours, theirs = theirs, ours

    rows = through._default_manager.using(using).filter(**{ours: instance.pk})
    if pk_set is not None:
        rows = rows.filter(**{f'{theirs}__in': pk_set})
    return list(rows.values_list(f'{theirs}_id', flat=True))


def on_relation_changed(sender, instance, action, reverse, model, pk_set, using=None, **kwargs):
    '''
    Log what an add, remove or clear changed, and nothing when it changed
    nothing: Django sends post_remove with every id asked for, related or
    not, and post_clear with none.  So what is about to go is read just
    before, from either side of the relation.
    '''

    owner, field = sender._audit_relation

    if action in ('pre_remove', 'pre_clear'):
        instance._audit_removed = None
        # Django sends this inside the transaction its delete runs in.  In
        # one that is already broken the delete is about to fail, and a query
        # here would only fail first, so none is made.  Otherwise the
        # savepoint keeps a query that fails from failing the delete after
        # it.  A remove then logs the ids that were asked for; a clear has
        # none, so relation_lookup_failed names the record it was for
        if transaction.get_connection(using).needs_rollback:
            return
        try:
            with transaction.atomic(using=using):
                instance._audit_removed = related_ids_stored(
                    sender, instance, reverse, using, pk_set if action == 'pre_remove' else None)
        except Exception:
            # the user's id when cleared from the user's side, the
            # organization's (say) when from the other: `reverse` says which
            logger.exception('relation_lookup_failed', category='audit',
                             source=structlog.contextvars.get_contextvars().get('source', 'command'),
                             model=model_label(owner), field=field, change=action.removeprefix('pre_'),
                             reverse=reverse, instance_id=str(instance.pk))
        return

    if action not in ('post_add', 'post_remove', 'post_clear'):
        return

    if action != 'post_add':
        removed = instance.__dict__.pop('_audit_removed', None)
        if removed is not None:
            pk_set = removed
    if not pk_set:
        return  # already there, or nothing to take out

    if reverse:
        # e.g. organization.users.add(user): logged from the user's side
        object_ids, related_ids = sorted(pk_set), [instance.pk]
    else:
        object_ids, related_ids = [instance.pk], sorted(pk_set)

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

    pre_save.connect(remember_user_flags, sender=apps.get_model('users.rideuser'),
                     dispatch_uid='audit-user-flags')

    for label, field in AUDITED_RELATIONS:
        model = apps.get_model(label)
        through = getattr(model, field).through
        through._audit_relation = (model, field)
        m2m_changed.connect(on_relation_changed, sender=through, dispatch_uid=f'audit-m2m-{label}-{field}')
