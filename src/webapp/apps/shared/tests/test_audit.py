import uuid
from types import SimpleNamespace

from structlog.contextvars import bound_contextvars

from allauth.socialaccount.models import SocialAccount
from django.contrib.auth import get_user_model
from django.contrib.admin import site as admin_site
from django.contrib.sessions.backends.db import SessionStore
from django.test import RequestFactory, TestCase

from apps.events.models import Note, QueuedEventNotification
from apps.organizations.models import Organization
from apps.shared.request_logging import USER_GUID_SESSION_KEY
from apps.users.signals import on_logged_in
from .utils import capture, events

User = get_user_model()


def audit_lines(logs):
    return [log for log in logs if log.get('category') == 'audit']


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

    def test_lines_hold_no_field_values(self):
        with capture() as logs:
            user = User.objects.create(username='someone', first_name='Private', email='private@example.com')
            user.last_name = 'Person'
            user.save()

        assert [log['event'] for log in audit_lines(logs)] == ['record_created', 'record_updated']
        assert 'Private' not in str(logs) and 'private@' not in str(logs) and 'Person' not in str(logs)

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
            (str(self.user.pk), 'clear', []),
        ]
        assert {log['field'] for log in events(logs, 'relation_changed')} == {'organizations'}

    def test_unaudited_models_not_logged(self):
        with capture() as logs:
            QueuedEventNotification.objects.create(event_uuid=uuid.uuid4())

        assert audit_lines(logs) == []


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
        [action] = events(lines, 'admin_action')
        assert action['action'] == 'delete_selected'
        assert action['selected'] == 3
        assert {log['admin_action'] for log in logs if 'admin_action' in log} == {'delete_selected'}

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


class TestAuthLogging(TestCase):
    def test_login_stores_guid(self):
        user = User.objects.create(username='idir__someone')
        SocialAccount.objects.create(user=user, provider='idir', uid='sub@azureidir',
                                     extra_data={'userinfo': {'idir_user_guid': 'ABC123GUID'}})
        request = RequestFactory().get('/accounts/oidc/idir/login/callback/')
        request.session = SessionStore()
        request.session.create()

        with capture() as logs:
            on_logged_in(sender=User, request=request, user=user)

        [line] = events(logs, 'user_logged_in')
        assert line['category'] == 'auth'
        assert line['provider'] == 'idir'
        assert line['user_id'] == user.pk
        assert line['user_guid'] == 'ABC123GUID'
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
