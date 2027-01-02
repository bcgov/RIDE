import json
import random
from io import StringIO
from unittest.mock import Mock, patch
from zoneinfo import ZoneInfo

from allauth.socialaccount.models import SocialAccount
from django.contrib.auth import get_user_model
from django.contrib.gis.geos import LineString
from django.core.management import call_command
from django.core.management.base import CommandError
from django.test import SimpleTestCase, TestCase, override_settings

from apps.events.management.commands.seed_data import (
    OPERATORS_ORGANIZATION,
    SAMPLE_ID_START,
    SAMPLE_USER_PREFIX,
    Command,
    sample_segments,
)
from apps.events.models import Event
from apps.organizations.models import Organization, ServiceArea
from apps.segments.models import AvalancheArea, Route, Segment, nearby_routes, nearby_segments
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

        # the tlids of events in an area come from the route planner
        route = Mock(ok=True, **{'json.return_value': {'tlids': [7]}})
        patcher = patch('apps.events.avalanche.requests.get', return_value=route)
        patcher.start()
        self.addCleanup(patcher.stop)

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

    def assert_locked_by_linked_events(self, areas, count):
        ''' That many areas have an active event, each linked to two of its points, in order, and the rest none '''

        events = list(Event.objects.filter(avalanche_area__isnull=False))
        locked = {area.id: area for area in areas if has_active_events(area)}
        self.assertEqual(len(events), count)
        self.assertEqual(sorted(event.avalanche_area for event in events), sorted(locked))

        for event in events:
            ids = [point['id'] for point in locked[event.avalanche_area].points]
            self.assertLess(ids.index(event.avalanche_start), ids.index(event.avalanche_end))
            self.assertEqual([member.geom_type for member in event.geometry], ['Point', 'Point', 'LineString'])
            self.assertEqual((event.category, event.status, event.approved), ('Avalanche', 'Active', True))
        return events

    def test_areas_anywhere_by_user_without_organizations(self):
        areas = self.create(3)

        self.assertEqual(len(areas), 3)
        self.assert_valid(areas, self.user)
        self.assert_locked_by_linked_events(areas, 2)

    def test_incidents_and_whole_day_planned_events(self):
        events = self.assert_locked_by_linked_events(self.create(3), 2)

        self.assertEqual({event.event_type for event in events}, {'Incident', 'Planned event'})
        planned = next(event for event in events if event.event_type == 'Planned event')
        zone = ZoneInfo(planned.start['timezone'])
        self.assertEqual(planned.start_time.astimezone(zone).strftime('%H:%M'), '00:00')
        if planned.end_time:  # some go until further notice
            self.assertEqual(planned.end_time.astimezone(zone).strftime('%H:%M'), '23:59')

    def test_areas_in_organizations_by_outsider(self):
        organizations, outsider = self.command.create_organizations(2, self.user, 1)

        areas = self.create(2, organizations, outsider)

        self.assertEqual(len(areas), 2)
        self.assert_valid(areas, outsider)
        held = {area.id for entry in organizations for area in entry['areas']}
        self.assertTrue(all(area.area_id in held for area in areas))
        self.assert_locked_by_linked_events(areas, 1)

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

    def test_user_who_is_not_superuser_without_organizations(self):
        get_user_model().objects.create_user(username='submitter')

        with self.assertRaisesMessage(CommandError, "submitter is not a superuser, so can't set up avalanche areas"):
            call_command('seed_data', '--organizations', '0', '--chain-ups', '0', '--user', 'submitter',
                         stdout=StringIO())


class TestRandomEvent(SimpleTestCase):
    def categories(self, end):
        location = ({'coords': [-121.4, 49.4]}, end, {})
        return {Command().random_event(location, [])['details']['category'] for _ in range(300)}

    def test_avalanche_events_have_an_end_point(self):
        self.assertEqual(self.categories(end=None), {'Hazard', 'Special event', 'Construction', 'Maintenance'})
        self.assertIn('Avalanche', self.categories(end={'coords': [-121.5, 49.5], 'nearby': [{}]}))


class TestSegments(TestCase):
    def setUp(self):
        random.seed(1)
        self.command = Command(stdout=StringIO(), stderr=StringIO())

    def create(self, count):
        self.command.create_segments(count)
        return list(sample_segments().filter(latest=True, deleted=False).select_related('route'))

    def area_of(self, segment):
        areas = [area for area in ServiceArea.objects.filter(parent__isnull=False) if int(segment.id) in area.segments]
        self.assertEqual(len(areas), 1)
        return areas[0]

    def assert_shared(self, segments):
        '''
        The last segment's first km is on another highway's segment too, but
        its end isn't.  Returns that segment.
        '''

        segment = max(segments, key=lambda s: int(s.id))
        point = segment.geometry.transform(3005, clone=True).interpolate(1000)
        point.transform(4326)
        others = [other for other in nearby_segments(point) if other.route_id != segment.route_id]
        self.assertTrue(others)
        self.assertEqual(nearby_routes(segment.secondary_point), [segment.route])
        self.assertIn(f'{segment.name} (segment {segment.id}) follows ', self.command.stdout.getvalue())
        return others[0]

    def test_segments_lie_in_their_service_area(self):
        segments = self.create(8)

        self.assertEqual(len(segments), 8)
        for segment in segments:
            self.assertTrue(segment.geometry.valid)
            self.assertGreater(len(segment.geometry.coords), 10)
            self.assertGreater(segment.geometry.transform(3005, clone=True).length, 2000)
            self.assertEqual(segment.primary_point.coords, segment.geometry.coords[0])
            self.assertEqual(segment.secondary_point.coords, segment.geometry.coords[-1])
            self.assertLess(segment.primary_mp, segment.secondary_mp)
            self.assertTrue(segment.name.startswith(segment.route.name.replace('Highway ', 'Hwy ') + ' - '))
            self.assertTrue(segment.route.name.startswith('Highway '))

            area = self.area_of(segment)
            self.assertTrue(area.geometry.contains(segment.geometry))
            self.assertIn(segment.route_id, area.routes)
            self.assertIn(int(segment.id), area.parent.segments)
            self.assertIn(segment.route_id, area.parent.routes)

    def test_mileposts_and_order_follow_each_highway(self):
        segments = self.create(12)

        for route_id in {segment.route_id for segment in segments}:
            on_route = Segment.current.filter(route_id=route_id)
            ministry = [s for s in on_route if int(s.id) < SAMPLE_ID_START]
            generated = sorted((s for s in segments if s.route_id == route_id), key=lambda s: s.sorting_order)
            for earlier, later in zip(generated, generated[1:]):
                self.assertLess(earlier.sorting_order, later.sorting_order)
                self.assertLessEqual(earlier.secondary_mp, later.primary_mp)
            if ministry:
                self.assertGreater(generated[0].sorting_order, max(s.sorting_order for s in ministry))

    def test_one_follows_a_ministry_segment_then_turns_off(self):
        segments = self.create(4)

        other = self.assert_shared(segments)
        self.assertLess(int(other.id), SAMPLE_ID_START)

    def test_one_follows_a_generated_segment_without_ministry_ones(self):
        Segment.objects.all().delete()

        segments = self.create(4)

        self.assertEqual(len(segments), 4)
        other = self.assert_shared(segments)
        self.assertGreaterEqual(int(other.id), SAMPLE_ID_START)

    def test_one_follows_a_generated_segment_when_ministry_ones_are_too_short(self):
        for segment in Segment.objects.all():
            x, y = segment.geometry.coords[0]
            Segment.objects.filter(pk=segment.pk).update(geometry=LineString((x, y), (x + 0.001, y), srid=4326))

        other = self.assert_shared(self.create(4))
        self.assertGreaterEqual(int(other.id), SAMPLE_ID_START)

    def test_new_routes_get_sample_ids(self):
        Segment.objects.all().delete()
        Route.objects.all().delete()

        segments = self.create(6)

        self.assertTrue(all(segment.route_id >= SAMPLE_ID_START for segment in segments))

    def test_seed_repeats_and_clear_keeps_ministry_segments(self):
        get_user_model().objects.create_superuser(username='admin')
        ministry = Segment.current.first()
        real = Segment.objects.create(id='777', route=ministry.route, name='Hwy 1 - Real Rd to Other Rd',
                                      description='Highway 1', sorting_order=1, primary_mp=0,
                                      primary_point=ministry.primary_point, secondary_mp=1,
                                      secondary_point=ministry.secondary_point, geometry=ministry.geometry)
        before = {area.id: (list(area.segments), list(area.routes)) for area in ServiceArea.objects.all()}
        segments_before = Segment.objects.count()
        routes_before = Route.objects.count()
        args = ['seed_data', '--segments', '6', '--seed', '3', '--count', '1', '--pending', '0',
                '--organizations', '0', '--road-conditions', '0', '--chain-ups', '0',
                '--avalanche-areas', '0', '--user', 'admin']

        def made():
            return [(s.id, s.route.name, s.name, s.description, s.geometry.wkt)
                    for s in sample_segments().select_related('route').order_by('number')]

        call_command(*args, stdout=StringIO())
        first = made()
        call_command(*args, '--clear', stdout=StringIO())

        self.assertEqual(len(first), 6)
        self.assertEqual(made(), first)

        output = StringIO()
        Command(stdout=output, stderr=StringIO()).clear()

        self.assertIn('and 6 sample segments', output.getvalue())
        self.assertFalse(sample_segments().exists())
        self.assertFalse(Route.objects.filter(id__gte=SAMPLE_ID_START).exists())
        self.assertEqual(Segment.objects.count(), segments_before)
        self.assertEqual(Route.objects.count(), routes_before)
        self.assertTrue(Segment.objects.filter(pk=real.pk).exists())
        self.assertEqual({area.id: (list(area.segments), list(area.routes)) for area in ServiceArea.objects.all()},
                         before)

    def test_count_must_not_be_negative(self):
        with self.assertRaisesMessage(CommandError, '--segments, --road-conditions'):
            call_command('seed_data', '--segments', '-1', stdout=StringIO())
