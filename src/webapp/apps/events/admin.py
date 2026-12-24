from datetime import timedelta

import structlog

from django.contrib import admin, messages
from django.db import transaction
from django.utils import timezone

from ..shared.audit import audit, audit_bulk
from .enums import NotificationKind, EventType
from .models import (Condition, Event, EventReminderNotification, Open511SyncQueue, QueuedEventNotification,
                     TrafficImpact, _is_notification_disabled)
from .serializers import EventSerializer
from ..users.models import get_task_user

logger = structlog.get_logger(__name__)


class YesNoFilter(admin.SimpleListFilter):
    yes_label = 'Yes'
    no_label = 'No'

    def lookups(self, request, model_admin):
        return (
            ('yes', self.yes_label),
            ('no', self.no_label),
        )

    def apply_yes(self, queryset):
        raise NotImplementedError

    def apply_no(self, queryset):
        raise NotImplementedError

    def queryset(self, request, queryset):
        value = self.value()
        if value == 'yes':
            return self.apply_yes(queryset)
        if value == 'no':
            return self.apply_no(queryset)
        return queryset


class RoadConditionsFilter(YesNoFilter):
    title = 'road conditions'
    parameter_name = 'road_conditions'
    yes_label = 'Road conditions only'
    no_label = 'Exclude road conditions'

    def apply_yes(self, queryset):
        return queryset.filter(event_type=EventType.ROAD_CONDITION)

    def apply_no(self, queryset):
        return queryset.exclude(event_type=EventType.ROAD_CONDITION)


class ActiveEventsFilter(YesNoFilter):
    title = 'active events'
    parameter_name = 'active_events'
    yes_label = 'Active only'
    no_label = 'Inactive only'

    def apply_yes(self, queryset):
        return queryset.filter(status='Active')

    def apply_no(self, queryset):
        return queryset.filter(status='Inactive')


class LatestFilter(YesNoFilter):
    title = 'latest'
    parameter_name = 'latest'
    yes_label = 'Latest only'
    no_label = 'Not latest'

    def apply_yes(self, queryset):
        return queryset.filter(latest=True)

    def apply_no(self, queryset):
        return queryset.filter(latest=False)


class LatestApprovedFilter(YesNoFilter):
    title = 'latest approved'
    parameter_name = 'latest_approved'
    yes_label = 'Latest approved only'
    no_label = 'Not latest approved'

    def apply_yes(self, queryset):
        return queryset.filter(latest_approved=True)

    def apply_no(self, queryset):
        return queryset.filter(latest_approved=False)


class FailedAttemptsFilter(YesNoFilter):
    title = 'failed attempts'
    parameter_name = 'failed'
    yes_label = 'Failed at least once'
    no_label = 'Not attempted yet'

    def apply_yes(self, queryset):
        return queryset.filter(attempts__gt=0)

    def apply_no(self, queryset):
        return queryset.filter(attempts=0)


@admin.action(description='Create dummy inactive event (advance ID sequence)')
@transaction.atomic
def create_dummy_inactive_event(modeladmin, request, queryset):
    # Ignore selection; Django still requires at least one row checked.
    event_id = EventSerializer().get_id()
    now = timezone.now()
    # bulk_create bypasses Model.save(), so Open511 sync never runs.
    Event.objects.bulk_create([
        Event(
            id=event_id,
            event_type=EventType.INCIDENT.label,
            status='Inactive',
            approved=True,
            latest=True,
            latest_approved=True,
            version=0,
            user=get_task_user(),
            additional='Dummy placeholder for event ID sequence',
            last_inactivated=now - timedelta(days=30),
            created=now,
            last_updated=now,
        )
    ])
    audit('created', Event, [event_id], version=0)
    prefix, number = event_id.rsplit('-', 1)
    modeladmin.message_user(
        request,
        f'Created dummy inactive event {event_id}. '
        f'Next event will be {prefix}-{int(number) + 1}.',
        level=messages.SUCCESS,
    )


@admin.action(description='Rebuild relevant road condition polygons (rounded/simplified)')
def rebuild_rc_polygons(modeladmin, request, queryset):
    events = list(
        Event.relevant.filter(event_type=EventType.ROAD_CONDITION)
        .only('pk', 'event_type', 'geometry')
    )
    for event in events:
        event.polygon = event._build_polygon()

    # bulk_update bypasses save
    Event.objects.bulk_update(events, ['polygon'], batch_size=500)
    audit_bulk('updated', Event, len(events))
    modeladmin.message_user(
        request,
        f'Rebuilt polygons for {len(events)} live road conditions.',
        level=messages.SUCCESS,
    )


@admin.action(description='Simplify relevant event coordinates (lines ~10m, 5 places)')
def simplify_event_coords(modeladmin, request, queryset):
    events = list(Event.relevant.only('pk', 'event_type', 'geometry', 'start', 'end'))
    for event in events:
        event._simplify_coords()
        event.polygon = event._build_polygon()

    # bulk_update bypasses save
    Event.objects.bulk_update(events, ['geometry', 'start', 'end', 'polygon'], batch_size=500)
    audit_bulk('updated', Event, len(events))
    modeladmin.message_user(
        request,
        f'Simplified coordinates for {len(events)} relevant events.',
        level=messages.SUCCESS,
    )


# DBC22-7322: admin actions to email yourself notifications, as in DBC22-6954
def _send_test_notification(event, kind, user):
    ''' Email user one version's notification; returns emails sent, None if it sends none '''
    from .tasks import get_notification_status, get_published_baseline, send_event_notification

    phrase = 'updated'
    if kind is None:  # whatever this version would send
        result = get_notification_status(event)
        if not result:
            return None
        kind, baseline, phrase = result
    else:
        # Cleared shows the selected version, not the one before it
        baseline = event if kind == NotificationKind.CLEARED else get_published_baseline(event)

    sent = send_event_notification(event, kind, baseline, phrase, recipients=[user])
    if not sent:
        raise ValueError('no email was sent: it could not be built (e.g. invalid event data) or the send failed')
    return sent


def _report_test_notifications(modeladmin, request, sent, failed):
    if failed:
        modeladmin.message_user(request, f'Sent {sent} notification email(s) to {request.user.email}; '
                                         f'could not send for {", ".join(failed)} (see the logs).',
                                level=messages.ERROR)
    elif sent:
        modeladmin.message_user(request, f'Sent {sent} notification email(s) to {request.user.email}')
    else:
        modeladmin.message_user(request, 'No notification emails were sent: no selected version sends one.',
                                level=messages.WARNING)


def _send_test_notifications(modeladmin, request, queryset, kind=None):
    if not request.user.email:
        modeladmin.message_user(request, 'Add an email address to your user to receive notifications.',
                                level=messages.ERROR)
        return

    if _is_notification_disabled():
        modeladmin.message_user(request, 'Event notifications are turned off (DISABLE_EVENT_NOTIFICATIONS).',
                                level=messages.ERROR)
        return

    sent = 0
    failed = []
    for event in queryset.select_related('user', 'service_area', 'segment', 'chainup'):
        try:
            sent += _send_test_notification(event, kind, request.user) or 0
        except Exception:
            logger.exception('test_notification_failed', event_id=event.id, version=event.version)
            failed.append(f'{event.id} v{event.version}')

    _report_test_notifications(modeladmin, request, sent, failed)


@admin.action(description="Email me this version's notification")
def send_me_version_notification(modeladmin, request, queryset):
    _send_test_notifications(modeladmin, request, queryset)


@admin.action(description="Email me a 'New' notification")
def send_me_new_notification(modeladmin, request, queryset):
    _send_test_notifications(modeladmin, request, queryset, NotificationKind.NEW)


@admin.action(description="Email me an 'Updated' notification (vs last published version)")
def send_me_updated_notification(modeladmin, request, queryset):
    _send_test_notifications(modeladmin, request, queryset, NotificationKind.UPDATED)


@admin.action(description="Email me a 'Cleared' notification")
def send_me_cleared_notification(modeladmin, request, queryset):
    _send_test_notifications(modeladmin, request, queryset, NotificationKind.CLEARED)


@admin.action(description="Email me an 'Overdue' notification")
def send_me_overdue_notification(modeladmin, request, queryset):
    _send_test_notifications(modeladmin, request, queryset, NotificationKind.OVERDUE)


@admin.register(Event)
class EventAdmin(admin.ModelAdmin):
    list_filter = (
        RoadConditionsFilter,
        ActiveEventsFilter,
        LatestFilter,
        LatestApprovedFilter,
    )
    list_display = ('id', 'event_type', 'status', 'user', 'latest', 'approved', 'latest_approved')
    search_fields = ['id']
    actions = [
        create_dummy_inactive_event, rebuild_rc_polygons, simplify_event_coords,
        send_me_version_notification, send_me_new_notification, send_me_updated_notification,
        send_me_cleared_notification, send_me_overdue_notification,
    ]


@admin.register(TrafficImpact)
class TrafficImpactAdmin(admin.ModelAdmin):
    list_filter = ('closed',)
    list_display = ('id', 'label', 'order', 'closed')
    search_fields = ['id', 'label']


@admin.register(Condition)
class ConditionAdmin(admin.ModelAdmin):
    list_display = ('id', 'label', 'order')
    search_fields = ['id', 'label']


# DBC22-7326: mirrors DBC's QueuedEventNotificationAdmin
@admin.action(description="Send all queued event notifications")
def send_all_queued_event_notifications(modeladmin, request, queryset):
    from .tasks import send_queued_event_notifications
    send_queued_event_notifications()


@admin.register(QueuedEventNotification)
class QueuedEventNotificationAdmin(admin.ModelAdmin):
    readonly_fields = ('id', 'created', 'last_updated')
    list_display = ('id', 'event_uuid', 'created')
    actions = [send_all_queued_event_notifications]


@admin.register(EventReminderNotification)
class EventReminderNotificationAdmin(admin.ModelAdmin):
    readonly_fields = ('id', 'created', 'last_updated')
    list_display = ('id', 'event_id', 'kind', 'next_update', 'last_sent', 'count', 'stopped')
    list_filter = ['kind', 'stopped']
    search_fields = ['event_id']


@admin.action(description='Purge all queued Open511 syncs')
def purge_open511_queue(modeladmin, request, queryset):
    # Ignore selection; Django still requires at least one row checked.
    count, _ = Open511SyncQueue.objects.all().delete()
    audit_bulk('deleted', Open511SyncQueue, count)
    modeladmin.message_user(
        request,
        f'Purged {count} queued Open511 syncs.',
        level=messages.SUCCESS,
    )


@admin.action(description='Sync all queued Open511 rows')
def sync_open511_queue_now(modeladmin, request, queryset):
    from huey.exceptions import TaskLockedException
    from .tasks import sync_open511_queue

    # Ignore selection; same lock as the periodic task so rows aren't sent twice
    try:
        sync_open511_queue.call_local(manual=True)

    except TaskLockedException:
        modeladmin.message_user(request, 'Open511 sync already running, try again shortly.', level=messages.WARNING)
        return

    remaining = Open511SyncQueue.objects.count()
    modeladmin.message_user(
        request,
        f'Synced queued Open511 rows; {remaining} left in queue.',
        level=messages.SUCCESS if not remaining else messages.WARNING,
    )


@admin.register(Open511SyncQueue)
class Open511SyncQueueAdmin(admin.ModelAdmin):
    actions = [sync_open511_queue_now, purge_open511_queue]
    list_filter = (FailedAttemptsFilter, 'event__event_type', 'created')
    list_display = ('event_key', 'event', 'previous', 'attempts', 'created')
    list_select_related = ('event', 'previous')
    search_fields = ['event_key']
    raw_id_fields = ('event', 'previous')
    ordering = ('created',)
