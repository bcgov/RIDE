import json
import random
from io import StringIO

from allauth.socialaccount.models import SocialAccount
from django.contrib.auth import get_user_model
from django.core.management import call_command
from django.core.management.base import CommandError
from django.test import TestCase, override_settings

from apps.events.management.commands.seed_data import OPERATORS_ORGANIZATION, SAMPLE_USER_PREFIX, Command
from apps.organizations.models import Organization, ServiceArea
from apps.segments.models import AvalancheArea
from apps.segments.serializers import AvalancheAreaSerializer, has_active_events


class TestGrantAdmins(TestCase):
    def setUp(self):
        # Migrations create taskuser
        self.existing = get_user_model().objects.count()

    def new_users(self):
        return get_user_model().objects.count() - self.existing

    def grant(self):
        command = Command(stdout=StringIO(), stderr=StringIO())
        command.grant_admins()
        return command.stdout.getvalue()

    @override_settings(RIDE_ADMIN_IDIRS=[])
    def test_does_nothing_when_unset(self):
        self.grant()

        self.assertEqual(self.new_users(), 0)

    @override_settings(RIDE_ADMIN_IDIRS=['JSMITH', ' ', 'jsmith'])
    def test_creates_one_passwordless_admin_per_idir(self):
        self.grant()

        self.assertEqual(self.new_users(), 1)
        user = get_user_model().objects.get(username__startswith='idir__')
        self.assertEqual(user.username, 'idir__JSMITH')
        self.assertTrue(user.is_staff)
        self.assertTrue(user.is_superuser)
        self.assertFalse(user.has_usable_password())

    @override_settings(RIDE_ADMIN_IDIRS=['jsmith'])
    def test_promotes_existing_idir_user(self):
        user = get_user_model().objects.create_user(username='idir__JSMITH')
        self.existing += 1

        output = self.grant()

        user.refresh_from_db()
        self.assertTrue(user.is_superuser)
        self.assertEqual(self.new_users(), 0)
        self.assertIn('Made admin: idir__JSMITH', output)

    @override_settings(RIDE_ADMIN_IDIRS=['JSMITH'])
    def test_promotes_user_signed_in_under_another_username(self):
        user = get_user_model().objects.create_user(username='abc123@azureidir')
        self.existing += 1
        SocialAccount.objects.create(user=user, provider='idir', uid='abc123',
                                     extra_data={'userinfo': {'idir_username': 'JSmith'}})

        self.grant()

        user.refresh_from_db()
        self.assertTrue(user.is_staff)
        self.assertTrue(user.is_superuser)
        self.assertEqual(self.new_users(), 0)

    @override_settings(RIDE_ADMIN_IDIRS=['JSMITH'])
    def test_ignores_bceid_account_with_same_name(self):
        bceid = get_user_model().objects.create_user(username='bceid__JSMITH')
        SocialAccount.objects.create(user=bceid, provider='bceid', uid='def456',
                                     extra_data={'userinfo': {'bceid_username': 'JSMITH'}})

        self.grant()

        bceid.refresh_from_db()
        self.assertFalse(bceid.is_superuser)
        self.assertTrue(get_user_model().objects.get(username='idir__JSMITH').is_superuser)

    @override_settings(RIDE_ADMIN_IDIRS=['JSMITH'])
    def test_rerun_keeps_one_user(self):
        self.grant()
        output = self.grant()

        self.assertEqual(self.new_users(), 1)
        self.assertIn('Already admin: idir__JSMITH', output)

    @override_settings(RIDE_ADMIN_IDIRS=['JSMITH', 'ABROWN'])
    def test_admins_work_in_the_users_organizations(self):
        user = get_user_model().objects.create_superuser(username='admin')
        admins = Command(stdout=StringIO(), stderr=StringIO()).grant_admins()
        command = Command(stdout=StringIO(), stderr=StringIO())

        organizations, _ = command.create_organizations(3, user, 2, admins + [user])

        joined = {entry['organization'] for entry in organizations
                  if user in entry['approvers']}
        self.assertEqual(len(joined), 2)
        for admin in admins:
            for entry in organizations:
                self.assertEqual(admin in entry['approvers'], entry['organization'] in joined)
                self.assertNotIn(admin, entry['submitters'])
        # --user isn't added twice when it's also an admin
        for entry in organizations:
            self.assertLessEqual(entry['approvers'].count(user), 1)


class TestOperatorsOrganization(TestCase):
    def setUp(self):
        self.command = Command(stdout=StringIO(), stderr=StringIO())
        self.user = get_user_model().objects.create_superuser(username='admin')

    def test_has_every_service_area_and_the_members(self):
        tester = get_user_model().objects.create_user(username='idir__JSMITH')

        organization = self.command.create_operators_organization([self.user, tester])

        areas = ServiceArea.objects.filter(parent__isnull=False)
        self.assertTrue(areas.exists())
        self.assertEqual(organization.name, 'TMCBC Operators')
        self.assertEqual(set(organization.service_areas.all()), set(areas))
        self.assertEqual(set(organization.users.all()), {self.user, tester})

    def test_rerun_reuses_it(self):
        first = self.command.create_operators_organization([self.user])
        second = self.command.create_operators_organization([self.user])

        self.assertEqual(first, second)
        self.assertEqual(Organization.objects.filter(name=OPERATORS_ORGANIZATION).count(), 1)

    def test_leaves_its_areas_free_for_sample_organizations(self):
        self.command.create_operators_organization([self.user])

        organizations, _ = self.command.create_organizations(3, self.user, 2)

        self.assertEqual(len(organizations), 3)

    def test_is_the_members_only_organization(self):
        # the Users screen shows and saves only a user's first organization
        organization = self.command.create_operators_organization([self.user])
        self.command.create_organizations(3, self.user, 2)

        self.assertEqual(list(self.user.organizations.all()), [organization])


@override_settings(DISABLE_OPEN511_SYNC=True, DISABLE_EVENT_NOTIFICATIONS=True)
class TestAvalancheAreas(TestCase):
    def setUp(self):
        random.seed(1)
        self.user = get_user_model().objects.create_superuser(username='admin')
        self.command = Command(stdout=StringIO(), stderr=StringIO())

    def create(self, count, organizations=(), outsider=None):
        self.command.create_avalanche_areas(list(organizations), outsider, self.user,
                                            self.command.get_segments(), [], count)
        return list(AvalancheArea.current.select_related('area', 'user'))

    def assert_valid(self, areas, creator):
        for area in areas:
            data = {'name': area.name, 'points': area.points, 'geometry': json.loads(area.geometry.json)}
            # as an edit, so it isn't refused for overlapping itself
            serializer = AvalancheAreaSerializer(area, data=data)
            self.assertTrue(serializer.is_valid(), serializer.errors)
            self.assertEqual(area.user, creator)
            self.assertTrue(area.user.is_approver)
            self.assertTrue(area.road_name.startswith('Highway '))

    def test_areas_anywhere_by_user_without_organizations(self):
        areas = self.create(3)

        self.assertEqual(len(areas), 3)
        self.assert_valid(areas, self.user)
        self.assertEqual(sum(has_active_events(area) for area in areas), 1)

    def test_areas_in_organizations_by_outsider(self):
        organizations, outsider = self.command.create_organizations(2, self.user, 1)

        areas = self.create(2, organizations, outsider)

        self.assertEqual(len(areas), 2)
        self.assert_valid(areas, outsider)
        held = {area.id for entry in organizations for area in entry['areas']}
        self.assertTrue(all(area.area_id in held for area in areas))
        self.assertEqual(sum(has_active_events(area) for area in areas), 1)

    def test_one_area_is_not_locked(self):
        areas = self.create(1)

        self.assertEqual(len(areas), 1)
        self.assertFalse(has_active_events(areas[0]))

    def test_none_when_zero(self):
        call_command('seed_data', '--count', '1', '--pending', '0', '--road-conditions', '0', '--chain-ups', '0',
                     '--avalanche-areas', '0', '--organizations', '0', '--user', 'admin', stdout=StringIO())

        self.assertFalse(AvalancheArea.objects.exists())

    def test_clear_deletes_areas_made_by_sample_users(self):
        organizations, outsider = self.command.create_organizations(2, self.user, 1)
        self.create(2, organizations, outsider)
        AvalancheArea.current.first().delete()  # a second, deleted version

        command = Command(stdout=StringIO(), stderr=StringIO())
        command.clear()

        self.assertFalse(AvalancheArea.objects.exists())
        self.assertFalse(get_user_model().objects.filter(username__startswith=SAMPLE_USER_PREFIX).exists())
        self.assertIn('), 2 avalanche areas, ', command.stdout.getvalue())

    def test_user_who_is_not_approver_without_organizations(self):
        get_user_model().objects.create_user(username='submitter')

        with self.assertRaisesMessage(CommandError, "submitter is not an approver, so can't set up avalanche areas"):
            call_command('seed_data', '--organizations', '0', '--chain-ups', '0', '--user', 'submitter',
                         stdout=StringIO())
