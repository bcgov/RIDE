import uuid
from types import SimpleNamespace
from unittest import mock

from structlog.contextvars import bound_contextvars

from allauth.account.signals import user_signed_up
from allauth.socialaccount.models import SocialAccount
from allauth.socialaccount.signals import social_account_added, social_account_removed
from django.contrib.auth import authenticate, get_user_model
from django.contrib.auth.models import Group, Permission
from django.contrib.admin import ModelAdmin, site as admin_site
from django.contrib.sessions.backends.db import SessionStore
from django.core import serializers
from django.core.management import call_command
from django.db import connection, transaction
from django.http import HttpResponse
from django.test import RequestFactory, TestCase
from django.test.utils import CaptureQueriesContext

from apps.events.enums import EventType
from apps.events.models import Event, Note, QueuedEventNotification
from apps.organizations.models import Organization, ServiceArea
from apps.segments.enums import Direction
from apps.segments.models import ChainUp, Segment
from apps.shared.admin_site import AuditedModelAdmin
from apps.shared.request_logging import USER_GUID_SESSION_KEY
from apps.users.signals import on_logged_in
from config.adapter import RideAdapter, RideSocialAdapter
from .utils import capture, events

User = get_user_model()


def audit_lines(logs):
    return [log for log in logs if log.get('category') == 'audit']


def names(logs):
    return [log['event'] for log in audit_lines(logs)]


class TestModelAudit(TestCase):
    def setUp(self):
        self.user = User.objects.create(username='author', first_name='Private', email='private@example.com')

    def test_versioned_create_update_delete(self):
        with capture() as logs:
            note = Note(id='N-1', event='RIDE-1', text='first', user=self.user)
            note.save()
            note.text = 'second'
            note.save()
            note.delete()

        assert [(log['event'], log['version']) for log in audit_lines(logs)] == [
            ('record_created', 0), ('record_updated', 1), ('record_deleted', 2),
        ]
        assert {log['model'] for log in audit_lines(logs)} == {'events.note'}
        assert {log['object_id'] for log in audit_lines(logs)} == {'N-1'}
        assert {log['source'] for log in audit_lines(logs)} == {'command'}

    def test_saving_a_version_again_not_logged(self):
        # force_update fills derived fields (e.g. TLIDs) in the version there is
        event = Event.objects.create(id='RIDE-1', user=self.user, event_type=EventType.INCIDENT)
        event.tlids = [1]
        with capture() as logs:
            event.save(force_update=True)

        assert not audit_lines(logs)

    def test_soft_delete_without_versions(self):
        organization = Organization.objects.create(name='Org A')
        organization.deleted = True
        with capture() as logs:
            organization.save()

        assert [(log['event'], log['model']) for log in audit_lines(logs)] == [
            ('record_deleted', 'organizations.organization'),
        ]

    def test_lines_hold_no_field_values(self):
        with capture() as logs:
            user = User.objects.create(username='someone', first_name='Private', email='private@example.com')
            user.last_name = 'Person'
            user.save()

        assert [log['event'] for log in audit_lines(logs)] == ['record_created', 'record_updated']
        assert 'Private' not in str(logs)
        assert 'private@' not in str(logs)
        assert 'Person' not in str(logs)

    def test_last_login_not_logged(self):
        with capture() as logs:
            self.user.save(update_fields=['last_login'])

        assert audit_lines(logs) == []

    def test_organization_membership(self):
        org = Organization.objects.create(name='Org A')
        other = User.objects.create(username='other')

        with capture() as logs:
            self.user.organizations.add(org)
            org.users.add(other)  # reverse side
            self.user.organizations.clear()

        changes = [(log['object_id'], log['change'], log['related_ids'])
                   for log in events(logs, 'relation_changed')]
        assert changes == [
            (str(self.user.pk), 'add', [str(org.pk)]),
            (str(other.pk), 'add', [str(org.pk)]),
            (str(self.user.pk), 'clear', [str(org.pk)]),
        ]
        assert {log['field'] for log in events(logs, 'relation_changed')} == {'organizations'}

    def relation_changes(self, logs):
        return [(log['object_id'], log['change'], log['related_ids']) for log in events(logs, 'relation_changed')]

    def test_relation_left_as_it_was_not_logged(self):
        org, elsewhere = Organization.objects.create(name='Org A'), Organization.objects.create(name='Org B')
        other = User.objects.create(username='other')
        self.user.organizations.add(org)

        with capture() as logs:
            self.user.organizations.add(org)  # already in it
            self.user.organizations.remove(elsewhere)  # never was in it
            other.organizations.clear()  # in none
            # and from the organization's side
            org.users.add(self.user)
            org.users.remove(other)
            elsewhere.users.clear()

        assert audit_lines(logs) == []
        assert list(self.user.organizations.all()) == [org]

    def test_remove_logs_only_what_was_related(self):
        org, elsewhere = Organization.objects.create(name='Org A'), Organization.objects.create(name='Org B')
        other = User.objects.create(username='other')
        self.user.organizations.add(org)

        with capture() as logs:
            self.user.organizations.remove(org, elsewhere)
        assert self.relation_changes(logs) == [(str(self.user.pk), 'remove', [str(org.pk)])]

        self.user.organizations.add(org)
        with capture() as logs:
            org.users.remove(self.user, other)  # reverse side
        assert self.relation_changes(logs) == [(str(self.user.pk), 'remove', [str(org.pk)])]

    def test_one_query_for_what_is_removed(self):
        org = Organization.objects.create(name='Org A')
        self.user.organizations.set([org, Organization.objects.create(name='Org B')])

        with CaptureQueriesContext(connection) as queries:
            self.user.organizations.remove(org)
            self.user.organizations.clear()

        # the ids, from the relation's own table
        selects = [q['sql'] for q in queries if q['sql'].startswith('SELECT')]
        assert len(selects) == 2
        for sql in selects:
            assert sql.startswith('SELECT "users_rideuser_organizations"."organization_id"')
            assert 'JOIN' not in sql

    def test_failed_lookup_does_not_stop_the_remove(self):
        org = Organization.objects.create(name='Org A')
        self.user.organizations.add(org)

        def failing_query(*args, **kwargs):
            with connection.cursor() as cursor:
                cursor.execute('SELECT 1 FROM no_such_table')

        with capture() as logs, mock.patch('apps.shared.audit.related_ids_stored', failing_query):
            self.user.organizations.remove(org)

        # the transaction is still usable, and the line says what was asked for
        assert not self.user.organizations.exists()
        assert self.relation_changes(logs) == [(str(self.user.pk), 'remove', [str(org.pk)])]
        [failed] = events(logs, 'relation_lookup_failed')
        assert (failed['log_level'], failed['category'], failed['model'], failed['field'], failed['change']) == \
            ('error', 'audit', 'users.rideuser', 'organizations', 'remove')
        assert (failed['instance_id'], failed['reverse'], failed['source']) == (str(self.user.pk), False, 'command')

    def test_failed_lookup_for_a_clear_names_the_record(self):
        # a clear has no ids to fall back on, so the line says whose it was
        org = Organization.objects.create(name='Org A')
        self.user.organizations.add(org)

        def failing_query(*args, **kwargs):
            with connection.cursor() as cursor:
                cursor.execute('SELECT 1 FROM no_such_table')

        with capture() as logs, mock.patch('apps.shared.audit.related_ids_stored', failing_query):
            self.user.organizations.clear()
            self.user.organizations.add(org)
            org.users.clear()

        assert not self.user.organizations.exists()
        by_user, by_org = events(logs, 'relation_lookup_failed')
        assert (by_user['change'], by_user['instance_id'], by_user['reverse']) == ('clear', str(self.user.pk), False)
        assert (by_org['change'], by_org['instance_id'], by_org['reverse']) == ('clear', str(org.pk), True)
        assert [change for _, change, _ in self.relation_changes(logs)] == ['add']

    def test_no_lookup_in_a_broken_transaction(self):
        org = Organization.objects.create(name='Org A')
        self.user.organizations.add(org)

        # Django's own error for the delete, and nothing from the audit: a
        # lookup would have failed first and said so
        with capture() as logs:
            with self.assertRaises(transaction.TransactionManagementError), transaction.atomic():
                transaction.set_rollback(True)
                self.user.organizations.remove(org)

        assert logs == []
        assert list(self.user.organizations.all()) == [org]

    def test_organization_cleared_from_its_side(self):
        org = Organization.objects.create(name='Org A')
        other = User.objects.create(username='other')
        org.users.set([self.user, other])

        with capture() as logs:
            org.users.clear()

        assert [(log['object_id'], log['change'], log['related_ids'])
                for log in events(logs, 'relation_changed')] == [
            (str(self.user.pk), 'clear', [str(org.pk)]),
            (str(other.pk), 'clear', [str(org.pk)]),
        ]

    def test_group_permissions(self):
        group = Group.objects.create(name='Editors')
        first, second = Permission.objects.order_by('pk')[:2]

        with capture() as logs:
            group.permissions.add(first)
            second.group_set.add(group)  # reverse side
            group.permissions.remove(first)
            second.group_set.clear()

        lines = events(logs, 'relation_changed')
        assert [(log['change'], log['related_ids']) for log in lines] == [
            ('add', [str(first.pk)]),
            ('add', [str(second.pk)]),
            ('remove', [str(first.pk)]),
            ('clear', [str(second.pk)]),
        ]
        assert {(log['model'], log['object_id'], log['field']) for log in lines} == {
            ('auth.group', str(group.pk), 'permissions')}

    def test_unaudited_models_not_logged(self):
        with capture() as logs:
            QueuedEventNotification.objects.create(event_uuid=uuid.uuid4())

        assert audit_lines(logs) == []


class TestEventActions(TestCase):
    def setUp(self):
        self.user = User.objects.create(username='author')

    def create(self, **fields):
        return Event.objects.create(id='RIDE-1', user=self.user, event_type=EventType.INCIDENT, **fields)

    def save(self, event, **fields):
        for name, value in fields.items():
            setattr(event, name, value)
        with capture() as logs:
            event.save()
        return [(log['event'], log['version']) for log in audit_lines(logs)]

    def test_pending_change_approved(self):
        event = self.create(approved=True)

        assert self.save(event, approved=False, additional='changed') == [('record_updated', 1)]
        assert self.save(event, approved=True) == [('record_updated', 2), ('event_approved', 2)]
        # approved before and after: an ordinary edit
        assert self.save(event, additional='again') == [('record_updated', 3)]

    def test_new_event_logs_created_only(self):
        with capture() as logs:
            self.create(approved=True, status='Inactive')

        assert names(logs) == ['record_created']

    def test_cleared_and_reactivated(self):
        event = self.create(approved=True)

        assert self.save(event, status='Inactive') == [('record_updated', 1), ('event_cleared', 1)]
        assert self.save(event, additional='still cleared') == [('record_updated', 2)]
        assert self.save(event, status='Active') == [('record_updated', 3), ('event_reactivated', 3)]

    def test_pending_clear_logged_when_approved(self):
        event = self.create(approved=True)

        # asked for, but still published as active
        assert self.save(event, status='Inactive', approved=False) == [('record_updated', 1)]
        assert self.save(event, approved=True) == [
            ('record_updated', 2), ('event_approved', 2), ('event_cleared', 2)]

    def test_pending_clear_turned_down(self):
        event = self.create(approved=True)
        self.save(event, status='Inactive', approved=False)

        # it was never cleared, so it isn't reactivated
        assert self.save(event, status='Active', approved=True) == [('record_updated', 2), ('event_approved', 2)]

    def test_pending_reactivation_logged_when_approved(self):
        event = self.create(approved=True, status='Inactive')

        assert self.save(event, status='Active', approved=False) == [('record_updated', 1)]
        assert self.save(event, approved=True) == [
            ('record_updated', 2), ('event_approved', 2), ('event_reactivated', 2)]

    def test_cleared_over_a_pending_change(self):
        # as the end time task does, from the approved version
        event = self.create(approved=True)
        self.save(event, approved=False, additional='changed')
        published = Event.current.get(id='RIDE-1')

        assert self.save(published, status='Inactive') == [
            ('record_updated', 2), ('event_approved', 2), ('event_cleared', 2)]

    def test_first_approval(self):
        event = self.create()

        assert self.save(event, additional='changed') == [('record_updated', 1)]
        assert self.save(event, approved=True) == [('record_updated', 2), ('event_approved', 2)]

    def test_lines_match_the_record_lines(self):
        event = self.create()

        with capture() as logs, bound_contextvars(source='api', user_id=self.user.pk):
            event.approved = True
            event.status = 'Inactive'
            event.save()

        assert names(logs) == ['record_updated', 'event_approved', 'event_cleared']
        for line in audit_lines(logs):
            assert (line['model'], line['object_id'], line['version'], line['source'], line['user_id']) == \
                ('events.event', 'RIDE-1', 1, 'api', self.user.pk)
            assert 'status' not in line
            assert 'approved' not in line

    def test_deleting_logs_deleted_only(self):
        event = self.create(approved=True)
        self.save(event, approved=False, additional='changed')
        approved = Event.objects.get(id='RIDE-1', version=0)

        with capture() as logs:
            approved.delete()

        assert names(logs) == ['record_deleted']

    def test_one_query_for_the_version_before(self):
        def lookups(queries):
            # the two fields compared, not the whole row
            return [q['sql'] for q in queries if q['sql'].startswith('SELECT "events_event"."approved"')]

        # none for a new event, or for a version waiting for approval
        with CaptureQueriesContext(connection) as queries:
            event = self.create()
            self.save(event, additional='changed')
        assert lookups(queries) == []

        with CaptureQueriesContext(connection) as queries:
            self.save(event, approved=True)
            self.save(event, status='Inactive')
        assert len(lookups(queries)) == 2


class TestFixtures(TestCase):
    def load(self, fixture):
        with capture() as logs:
            for row in serializers.deserialize('json', fixture):
                row.save()
        return audit_lines(logs)

    def test_event_versions_log_record_lines_only(self):
        user = User.objects.create(username='author')
        event = Event.objects.create(id='RIDE-1', user=user, event_type=EventType.INCIDENT, approved=True)
        for changes in ({'approved': False}, {'approved': True}, {'status': 'Inactive'}):
            for name, value in changes.items():
                setattr(event, name, value)
            event.save()
        versions = Event.objects.filter(id='RIDE-1')
        fixture = serializers.serialize('json', versions.order_by('version'))
        versions.delete()

        # loaded in this order an approval and a clear would be named, and in
        # another order neither
        with CaptureQueriesContext(connection) as queries:
            lines = self.load(fixture)

        assert [(log['event'], log['version']) for log in lines] == [
            ('record_created', 0), ('record_updated', 1), ('record_updated', 2), ('record_updated', 3)]
        assert [q['sql'] for q in queries if q['sql'].startswith('SELECT "events_event"."approved"')] == []

    def test_user_flags_still_logged(self):
        # compared with the stored user, whatever order rows load in
        user = User.objects.create(username='someone')
        user.is_superuser = True
        fixture = serializers.serialize('json', [user])

        assert [log['event'] for log in self.load(fixture)] == ['record_updated', 'user_superuser_granted']


class TestUserFlags(TestCase):
    def setUp(self):
        self.user = User.objects.create(username='someone', first_name='Private')

    def save(self, user=None, update_fields=None, **flags):
        user = user or self.user
        for name, value in flags.items():
            setattr(user, name, value)
        with capture() as logs:
            user.save(update_fields=update_fields)
        assert {(log['model'], log['object_id'], log['source']) for log in audit_lines(logs)} <= {
            ('users.rideuser', str(user.pk), 'command')}
        return names(logs)

    def test_deactivated_and_reactivated(self):
        assert self.save(is_active=False) == ['record_updated', 'user_deactivated']
        assert self.save() == ['record_updated']
        assert self.save(is_active=True) == ['record_updated', 'user_reactivated']

    def test_staff_and_superuser(self):
        assert self.save(is_staff=True) == ['record_updated', 'user_staff_granted']
        assert self.save(is_superuser=True) == ['record_updated', 'user_superuser_granted']
        assert self.save(is_staff=False, is_superuser=False) == [
            'record_updated', 'user_staff_revoked', 'user_superuser_revoked']

    def test_compared_with_the_stored_user(self):
        # another copy of the user, e.g. a form's, not the one changed before
        self.save(is_staff=True)
        again = User.objects.get(pk=self.user.pk)

        assert self.save(again, is_staff=True) == ['record_updated']
        assert self.save(again, is_staff=False) == ['record_updated', 'user_staff_revoked']

    def test_created_staff_or_superuser_is_granted(self):
        with capture() as logs:
            User.objects.create(username='admin', is_staff=True, is_superuser=True)

        assert names(logs) == ['record_created', 'user_staff_granted', 'user_superuser_granted']

    def test_created_inactive_logs_nothing_more(self):
        with capture() as logs:
            User.objects.create(username='imported', is_active=False)

        assert names(logs) == ['record_created']

    def test_only_saved_flags_count(self):
        self.user.is_staff = True

        assert self.save(update_fields=['last_login']) == []
        assert self.save(update_fields=['first_name']) == ['record_updated']
        assert self.save(update_fields=['is_staff']) == ['record_updated', 'user_staff_granted']

    def test_lines_hold_no_field_values(self):
        with capture() as logs:
            self.user.is_active = False
            self.user.save()

        [line] = events(logs, 'user_deactivated')
        assert set(line) == {'event', 'log_level', 'category', 'component', 'source', 'model', 'object_id'}
        assert 'Private' not in str(logs)

    def test_sign_in_runs_no_extra_query(self):
        with CaptureQueriesContext(connection) as queries:
            self.user.save(update_fields=['last_login'])

        assert len(queries) == 1


class TestAdminAudit(TestCase):
    def setUp(self):
        self.admin = User.objects.create(username='admin', is_staff=True, is_superuser=True)
        self.client.force_login(self.admin)

    def admin_lines(self, logs):
        lines = audit_lines(logs)
        assert {log['source'] for log in lines} == {'admin'}
        assert {log['user_id'] for log in lines} == {self.admin.pk}
        return lines

    def test_user_add_change_delete(self):
        form = {'username': 'new-user', 'date_joined_0': '2026-01-01', 'date_joined_1': '00:00:00',
                'is_active': 'on'}

        with capture() as logs:
            response = self.client.post('/admin/users/rideuser/add/', form)
        assert response.status_code == 302, response.content
        user = User.objects.get(username='new-user')
        assert [(log['event'], log['object_id']) for log in self.admin_lines(logs)] == [
            ('record_created', str(user.pk))]

        with capture() as logs:
            response = self.client.post(f'/admin/users/rideuser/{user.pk}/change/',
                                        {**form, 'username': 'renamed'})
        assert response.status_code == 302, response.content
        assert [log['event'] for log in self.admin_lines(logs)] == ['record_updated']

        with capture() as logs:
            response = self.client.post(f'/admin/users/rideuser/{user.pk}/delete/', {'post': 'yes'})
        assert response.status_code == 302, response.content
        assert [(log['event'], log['object_id']) for log in self.admin_lines(logs)] == [
            ('record_deleted', str(user.pk))]

    def test_delete_selected(self):
        users = [User.objects.create(username=f'user-{i}') for i in range(3)]

        with capture() as logs:
            response = self.client.post('/admin/users/rideuser/', {
                'action': 'delete_selected', '_selected_action': [user.pk for user in users], 'post': 'yes',
            })

        assert response.status_code == 302
        lines = self.admin_lines(logs)
        assert sorted(log['object_id'] for log in events(lines, 'record_deleted')) == \
            sorted(str(user.pk) for user in users)
        # the action's name and how many rows were ticked come from the
        # request's context, once
        [action] = events(lines, 'admin_action')
        assert (action['model'], action['admin_action'], action['admin_action_selected']) == \
            ('users.rideuser', 'delete_selected', 3)
        assert action['select_across'] is False
        assert 'action' not in action
        assert 'selected' not in action
        assert {log['admin_action'] for log in logs if 'admin_action' in log} == {'delete_selected'}

    def test_delete_selected_not_confirmed(self):
        users = [User.objects.create(username=f'user-{i}') for i in range(3)]

        # the page asking "Are you sure?": nothing has run yet
        with capture() as logs:
            response = self.client.post('/admin/users/rideuser/', {
                'action': 'delete_selected', '_selected_action': [user.pk for user in users],
            })

        assert response.status_code == 200
        assert User.objects.filter(pk__in=[user.pk for user in users]).count() == 3
        assert audit_lines(logs) == []

    def test_delete_selected_refused(self):
        # a user with an event can't be deleted, confirmed or not
        user = User.objects.create(username='author')
        Event.objects.create(id='RIDE-1', user=user, event_type=EventType.INCIDENT)

        with capture() as logs:
            response = self.client.post('/admin/users/rideuser/', {
                'action': 'delete_selected', '_selected_action': [user.pk], 'post': 'yes',
            })

        assert response.status_code == 200
        assert User.objects.filter(pk=user.pk).exists()
        assert audit_lines(logs) == []

    def test_action_with_its_own_response(self):
        # e.g. an export: it has run, though Django has no redirect to send
        def export(modeladmin, request, queryset):
            return HttpResponse('id', content_type='text/csv')

        model_admin = type('ExportAdmin', (AuditedModelAdmin, ModelAdmin), {'actions': [export]})(User, admin_site)
        request = RequestFactory().post('/admin/users/rideuser/',
                                        {'action': 'export', '_selected_action': [self.admin.pk]})
        request.user = self.admin

        with capture() as logs:
            response = model_admin.response_action(request, User.objects.all())

        assert response.content == b'id'
        [line] = events(logs, 'admin_action')
        assert (line['category'], line['source'], line['model']) == ('audit', 'admin', 'users.rideuser')

    def test_no_action_chosen_or_nothing_ticked(self):
        with capture() as logs:
            self.client.post('/admin/users/rideuser/', {'action': 'delete_selected', 'post': 'yes'})
            self.client.post('/admin/users/rideuser/', {'action': '', '_selected_action': [self.admin.pk]})

        assert audit_lines(logs) == []

    def test_user_deactivated_and_made_staff(self):
        user = User.objects.create(username='someone')
        form = {'username': 'someone', 'date_joined_0': '2026-01-01', 'date_joined_1': '00:00:00',
                'is_staff': 'on'}

        with capture() as logs:
            response = self.client.post(f'/admin/users/rideuser/{user.pk}/change/', form)

        assert response.status_code == 302, response.content
        assert [(log['event'], log['object_id']) for log in self.admin_lines(logs)] == [
            ('record_updated', str(user.pk)),
            ('user_deactivated', str(user.pk)),
            ('user_staff_granted', str(user.pk)),
        ]

    def test_group_permissions_changed(self):
        group = Group.objects.create(name='Editors')
        kept, removed, added = Permission.objects.order_by('pk')[:3]
        group.permissions.set([kept, removed])

        with capture() as logs:
            response = self.client.post(f'/admin/auth/group/{group.pk}/change/',
                                        {'name': 'Editors', 'permissions': [kept.pk, added.pk]})

        assert response.status_code == 302, response.content
        changes = {(log['change'], *log['related_ids']) for log in events(self.admin_lines(logs), 'relation_changed')}
        assert changes == {('remove', str(removed.pk)), ('add', str(added.pk))}
        assert {(log['model'], log['object_id'], log['field'])
                for log in events(logs, 'relation_changed')} == {('auth.group', str(group.pk), 'permissions')}

    def test_unaudited_model_changes_logged_once(self):
        with capture() as logs:
            response = self.client.post('/admin/events/queuedeventnotification/add/',
                                        {'event_uuid': str(uuid.uuid4())})

        assert response.status_code == 302, response.content
        queued = QueuedEventNotification.objects.get()
        assert [(log['event'], log['model'], log['object_id']) for log in self.admin_lines(logs)] == [
            ('record_created', 'events.queuedeventnotification', str(queued.pk))]


    def test_unaudited_model_deleted_once(self):
        queued = QueuedEventNotification.objects.create(event_uuid=uuid.uuid4())

        with capture() as logs:
            response = self.client.post(f'/admin/events/queuedeventnotification/{queued.pk}/delete/',
                                        {'post': 'yes'})

        assert response.status_code == 302, response.content
        assert [(log['event'], log['object_id']) for log in self.admin_lines(logs)] == [
            ('record_deleted', str(queued.pk))]

    def test_social_account_change_logged(self):
        # signals skip SocialAccount updates (one at every sign in), but not admin's
        user = User.objects.create(username='idir__someone')
        account = SocialAccount.objects.create(user=user, provider='idir', uid='sub@azureidir')
        request = RequestFactory().post('/admin/socialaccount/socialaccount/')
        request.user = self.admin

        with capture() as logs, bound_contextvars(source='admin', user_id=self.admin.pk):
            account.user = self.admin
            account.save()
            admin_site._registry[SocialAccount].log_change(request, account, [])

        assert [(log['event'], log['model'], log['object_id']) for log in self.admin_lines(logs)] == [
            ('record_updated', 'socialaccount.socialaccount', str(account.pk))]


class TestUsersApiAudit(TestCase):
    def test_create_and_delete(self):
        admin = User.objects.create(username='admin', is_staff=True, is_superuser=True)
        self.client.force_login(admin)

        with capture() as logs:
            response = self.client.post('/api/users', {'username': 'api-user', 'password': 'pw'},
                                        content_type='application/json')
            assert response.status_code == 201, response.content
            user_id = response.json()['id']
            response = self.client.delete(f'/api/users/{user_id}')
            assert response.status_code == 204

        lines = [log for log in audit_lines(logs) if log['model'] == 'users.rideuser']
        assert [(log['event'], log['object_id'], log['source'], log['user_id']) for log in lines] == [
            ('record_created', str(user_id), 'api', admin.pk),
            ('record_deleted', str(user_id), 'api', admin.pk),
        ]

    def patch(self, user, data):
        with capture() as logs:
            response = self.client.patch(f'/api/users/{user.pk}', data, content_type='application/json')
        assert response.status_code == 200, response.content

        lines = audit_lines(logs)
        assert {(log['model'], log['object_id'], log['source'], log['user_id']) for log in lines} == {
            ('users.rideuser', str(user.pk), 'api', self.admin.pk)}
        return lines

    def test_update(self):
        self.admin = User.objects.create(username='admin', is_staff=True, is_superuser=True)
        self.client.force_login(self.admin)
        user = User.objects.create(username='someone')
        org = Organization.objects.create(name='Org A')
        user.organizations.add(org)

        # the Users screen sends is_approver with every edit; not an approver
        # before or after, so no permission was taken away
        assert [log['event'] for log in self.patch(user, {'is_approver': False})] == ['record_updated']

        # the approver permission is a relation: one record_updated, from the
        # serializer's save
        lines = self.patch(user, {'is_approver': True})
        assert [log['event'] for log in lines] == ['relation_changed', 'record_updated']
        assert (lines[0]['field'], lines[0]['change']) == ('user_permissions', 'add')
        assert user.is_approver
        assert [log['event'] for log in self.patch(user, {'is_approver': True})] == ['record_updated']

        lines = self.patch(user, {'is_approver': False})
        assert [log['event'] for log in lines] == ['relation_changed', 'record_updated']
        assert lines[0]['change'] == 'remove'
        assert not User.objects.get(pk=user.pk).is_approver

        # staff follows superuser
        assert [log['event'] for log in self.patch(user, {'is_superuser': True})] == [
            'record_updated', 'user_staff_granted', 'user_superuser_granted']
        # the view also takes an inactive user out of their organizations
        lines = self.patch(user, {'is_active': False})
        assert [log['event'] for log in lines] == ['record_updated', 'user_deactivated', 'relation_changed']
        assert (lines[2]['field'], lines[2]['change'], lines[2]['related_ids']) == (
            'organizations', 'clear', [str(org.pk)])
        # and has none left to be taken out of at the next edit
        assert [log['event'] for log in self.patch(user, {'first_name': 'Changed'})] == ['record_updated']
        assert [log['event'] for log in self.patch(user, {'is_active': True})] == [
            'record_updated', 'user_reactivated']


class TestChainUpAudit(TestCase):
    def setUp(self):
        self.admin = User.objects.create_superuser(username='admin', password='pw')
        self.client.force_login(self.admin)
        self.chainup = ChainUp.current.first()  # loaded by segments migration fixture

    def add_events(self, count):
        Event.objects.bulk_create([
            Event(id=f'RIDE-{number}', user=self.admin, event_type=EventType.CHAIN_UP, status='Inactive',
                  approved=True, latest=True, chainup=self.chainup)
            for number in range(count)
        ])

    def moved_events(self, logs):
        lines = [log for log in events(logs, 'records_updated') if log['model'] == 'events.event']
        return [(log['category'], log['count'], log['source'], log['user_id']) for log in lines]

    def test_events_moved_to_the_new_version(self):
        self.add_events(2)
        url = f'/api/chainups/{self.chainup.uuid}'

        with capture() as logs:
            response = self.client.patch(url, {'name': 'Renamed'}, content_type='application/json')
        assert response.status_code == 200, response.content
        assert self.moved_events(logs) == [('audit', 2, 'api', self.admin.pk)]

        latest = ChainUp.current.get(id=self.chainup.id)
        with capture() as logs:
            response = self.client.delete(f'/api/chainups/{latest.uuid}')
        assert response.status_code == 204, response.content
        assert self.moved_events(logs) == [('audit', 2, 'api', self.admin.pk)]

        with capture() as logs:
            response = self.client.post(f'{url}/restore')
        assert response.status_code == 200, response.content
        assert self.moved_events(logs) == [('audit', 2, 'api', self.admin.pk)]

    def test_no_line_without_events(self):
        with capture() as logs:
            response = self.client.patch(f'/api/chainups/{self.chainup.uuid}', {'name': 'Renamed'},
                                         content_type='application/json')

        assert response.status_code == 200, response.content
        assert events(logs, 'records_updated') == []
        assert [log['event'] for log in audit_lines(logs)] == ['record_updated']


class TestAuthLogging(TestCase):
    def test_login_stores_guid(self):
        user = User.objects.create(username='idir__someone')
        SocialAccount.objects.create(user=user, provider='idir', uid='sub@azureidir',
                                     extra_data={'userinfo': {'idir_user_guid': 'ABC123GUID'}})
        request = RequestFactory().get('/accounts/oidc/idir/login/callback/', headers={'user-agent': 'test-agent'})
        request.session = SessionStore()
        request.session.create()

        with capture() as logs:
            on_logged_in(sender=User, request=request, user=user)

        [line] = events(logs, 'user_logged_in')
        assert line['category'] == 'auth'
        assert line['provider'] == 'idir'
        assert line['user_id'] == user.pk
        assert line['user_guid'] == 'ABC123GUID'
        assert line['user_agent'] == 'test-agent'
        assert request.session[USER_GUID_SESSION_KEY] == 'ABC123GUID'

    def test_login_uses_the_account_signed_in_with(self):
        user = User.objects.create(username='idir__someone')
        SocialAccount.objects.create(user=user, provider='idir', uid='sub@azureidir',
                                     extra_data={'userinfo': {'idir_user_guid': 'IDIR-GUID'}})
        bceid = SocialAccount.objects.create(user=user, provider='bceid', uid='sub@bceid',
                                             extra_data={'userinfo': {'bceid_user_guid': 'BCEID-GUID'}})
        request = RequestFactory().get('/accounts/oidc/bceid/login/callback/')
        request.session = SessionStore()
        request.session.create()

        with capture() as logs:
            on_logged_in(sender=User, request=request, user=user, sociallogin=SimpleNamespace(account=bceid))

        [line] = events(logs, 'user_logged_in')
        assert (line['provider'], line['user_guid']) == ('bceid', 'BCEID-GUID')
        assert request.session[USER_GUID_SESSION_KEY] == 'BCEID-GUID'

    def test_guid_on_later_requests(self):
        user = User.objects.create(username='someone')
        self.client.force_login(user)
        session = self.client.session
        session[USER_GUID_SESSION_KEY] = 'GUID-1'
        session.save()

        with capture() as logs:
            self.client.get('/session')

        assert events(logs, 'request_finished')[0]['user_guid'] == 'GUID-1'

    def test_logout(self):
        user = User.objects.create(username='someone')
        self.client.force_login(user)

        with capture() as logs:
            self.client.logout()

        [line] = events(logs, 'user_logged_out')
        assert line['logged_out_user_id'] == user.pk

    def request(self):
        request = RequestFactory().post('/accounts/login/', HTTP_USER_AGENT='test-agent')
        request.session = SessionStore()
        return request

    def test_failed_sign_in(self):
        User.objects.create_user(username='someone', password='right-password')

        with capture() as logs:
            assert authenticate(self.request(), username='someone', password='wrong-password') is None

        [line] = events(logs, 'user_login_failed')
        assert line['log_level'] == 'warning'
        assert line['category'] == 'auth'
        assert line['user_agent'] == 'test-agent'
        # the credentials tried are personal details
        assert 'someone' not in str(logs)
        assert 'password' not in str(logs)

    def test_inactive_user_turned_away(self):
        user = User.objects.create(username='someone', is_active=False)

        with capture() as logs:
            response = RideAdapter().respond_user_inactive(self.request(), user)

        assert response.status_code == 302
        [line] = events(logs, 'login_denied_inactive')
        assert line['log_level'] == 'warning'
        assert line['category'] == 'auth'
        assert line['denied_user_id'] == user.pk

    def test_keycloak_sign_in_failed(self):
        with capture() as logs:
            RideSocialAdapter().on_authentication_error(
                self.request(), SimpleNamespace(id='idir'), error='unknown', exception=ConnectionError('refused'))

        [line] = events(logs, 'social_login_failed')
        assert line['log_level'] == 'error'
        assert line['category'] == 'auth'
        assert line['provider'] == 'idir'
        assert line['error'] == 'unknown'
        assert line['user_agent'] == 'test-agent'
        assert isinstance(line['exc_info'], ConnectionError)

    def test_sign_up(self):
        local = User.objects.create(username='local')
        keycloak = User.objects.create(username='idir__someone')

        with capture() as logs:
            user_signed_up.send(sender=User, request=self.request(), user=local)
            user_signed_up.send(sender=User, request=self.request(), user=keycloak,
                                sociallogin=SimpleNamespace(account=SimpleNamespace(provider='idir')))

        assert [(line['category'], line['new_user_id'], line['provider'])
                for line in events(logs, 'user_signed_up')] == [('auth', local.pk, 'local'), ('auth', keycloak.pk, 'idir')]
        assert 'idir__someone' not in str(logs)

    def test_social_account_linked_and_unlinked(self):
        user = User.objects.create(username='idir__someone')
        account = SocialAccount.objects.create(user=user, provider='idir', uid='sub@azureidir')

        with capture() as logs:
            social_account_added.send(sender=SocialAccount, request=self.request(),
                                      sociallogin=SimpleNamespace(user=user, account=account))
            social_account_removed.send(sender=SocialAccount, request=self.request(), socialaccount=account)

        [linked] = events(logs, 'social_account_linked')
        assert (linked['category'], linked['linked_user_id'], linked['provider']) == ('auth', user.pk, 'idir')
        [unlinked] = events(logs, 'social_account_unlinked')
        assert (unlinked['category'], unlinked['unlinked_user_id'], unlinked['provider']) == ('auth', user.pk, 'idir')
        assert 'sub@azureidir' not in str([linked, unlinked])

    def test_access_requested(self):
        user = User.objects.create(username='someone', email='someone@example.com')
        organization = Organization.objects.create(name='Org A')
        self.client.force_login(user)

        with capture() as logs, mock.patch('apps.users.views.send_access_request_email'):
            response = self.client.post('/api/users/request',
                                        {'type': 'ADD_TO_ORGANIZATION', 'organization': organization.id},
                                        content_type='application/json')

        assert response.status_code == 201, response.content
        [line] = events(logs, 'access_requested')
        assert line['log_level'] == 'info'
        assert line['category'] == 'auth'
        assert line['request_type'] == 'ADD_TO_ORGANIZATION'
        assert line['organization_id'] == organization.id
        assert line['user_id'] == user.pk
        assert 'someone@example.com' not in str(logs)


class TestCommandAudit(TestCase):
    ''' Commands that change records with QuerySet.update(), which skips the signals '''

    def bulk_lines(self, logs):
        return [(line['model'], line['count'], line['source']) for line in events(logs, 'records_updated')]

    def test_fix_area_names(self):
        ServiceArea.objects.create(id=900, name='Bulkley-Stikine', sortingOrder=900)

        with capture() as logs:
            call_command('fix_area_names')
        assert self.bulk_lines(logs) == [('organizations.servicearea', 1, 'command')]

        # nothing left to change: nothing logged
        with capture() as logs:
            call_command('fix_area_names')
        assert events(logs, 'records_updated') == []

    def test_update_segments(self):
        with capture() as logs:
            call_command('update_segments')

        assert self.bulk_lines(logs) == [('segments.segment', Segment.objects.count(), 'command')]

    def test_update_segment_names(self):
        with capture() as logs:
            call_command('update_segment_names')

        assert self.bulk_lines(logs) == [
            ('segments.segment', Segment.objects.count(), 'command'),
            ('segments.chainup', ChainUp.objects.count(), 'command'),
        ]

    def test_update_chainup_directions(self):
        expected = sum(ChainUp.objects.filter(name__icontains=direction.label).count() for direction in Direction)

        with capture() as logs:
            call_command('update_chainup_directions')

        assert self.bulk_lines(logs) == [('segments.chainup', expected, 'command')]

    def test_auto_clearing_end_time(self):
        user = User.objects.create(username='author')
        # Event.current is the latest approved version
        Event.objects.create(id='RIDE-1', user=user, event_type=EventType.INCIDENT, approved=True)

        with capture() as logs:
            call_command('test_auto_clearing', end='RIDE-1')

        assert self.bulk_lines(logs) == [('events.event', 1, 'command')]
