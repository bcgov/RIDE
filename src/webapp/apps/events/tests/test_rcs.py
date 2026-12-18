from datetime import datetime, timedelta, timezone
from unittest.mock import patch

from django.contrib.auth import get_user_model
from django.db import connection
from django.test import TestCase
from django.test.utils import CaptureQueriesContext

from apps.events.enums import EventType
from apps.events.models import Condition, Event
from apps.segments.models import Segment


# local .env may enable toolbar; it renders even on json and needs djdt urls
@patch('config.settings.django.SHOW_DEBUG_TOOLBAR', False)
class TestRcsList(TestCase):
    def setUp(self):
        self.user = get_user_model().objects.create_superuser(username='admin', password='pw')
        self.client.force_login(self.user)
        # loaded by the migrations' fixtures
        self.segments = list(Segment.current.all()[:5])
        self.condition = Condition.objects.first()

    def create_rc(self, event_id, segment, status='Active', **extra):
        return Event.objects.create(
            id=event_id, user=self.user, event_type=EventType.ROAD_CONDITION, from_bulk=True, status=status,
            approved=True, segment=segment, conditions=[{'id': self.condition.id, 'label': self.condition.label}],
            **extra,
        )

    def get_rcs(self):
        response = self.client.get('/api/rcs')
        assert response.status_code == 200
        return response.json()

    def test_one_per_segment(self):
        reactivated, cleared = self.segments[:2]
        self.create_rc('RIDE-1', reactivated, 'Inactive')
        self.create_rc('RIDE-2', reactivated, 'Inactive')
        self.create_rc('RIDE-3', reactivated)
        self.create_rc('RIDE-4', cleared, 'Inactive')
        self.create_rc('RIDE-5', cleared, 'Inactive')

        rcs = sorted((rc['id'], rc['segment']) for rc in self.get_rcs())
        assert rcs == [('RIDE-3', str(reactivated.uuid)), ('RIDE-5', str(cleared.uuid))]

    def test_active_before_later_cleared(self):
        self.create_rc('RIDE-1', self.segments[0])
        self.create_rc('RIDE-2', self.segments[0], 'Inactive')
        assert [rc['id'] for rc in self.get_rcs()] == ['RIDE-1']

    def test_last_cleared_by_clearing_time(self):
        cleared = datetime.now(timezone.utc) - timedelta(days=2)
        older = self.create_rc('RIDE-1', self.segments[0], 'Inactive', last_inactivated=cleared)
        self.create_rc('RIDE-2', self.segments[0], 'Inactive', last_inactivated=cleared + timedelta(days=1))

        # a later edit moves last_updated, not when it was cleared
        older.additional = 'Edited after the newer one was cleared'
        older.save()

        assert [rc['id'] for rc in self.get_rcs()] == ['RIDE-2']

    def test_first_reported(self):
        rc = self.create_rc('RIDE-1', self.segments[0])
        rc.user = get_user_model().objects.create_user(username='other', first_name='Other')
        rc.additional = 'Changed'
        rc.save()

        data = self.get_rcs()[0]
        assert data['version'] == 1
        assert data['user']['id'] == rc.user.id
        assert data['first_reported']['user']['id'] == self.user.id
        assert data['first_reported']['date']

    def test_condition_labels_looked_up(self):
        self.create_rc('RIDE-1', self.segments[0])
        expected = [{'id': self.condition.id, 'label': self.condition.label}]
        for stored in ([self.condition.id], [{'id': self.condition.id}]):
            Event.objects.update(conditions=stored)
            assert self.get_rcs()[0]['conditions'] == expected

    def get_queries(self):
        with CaptureQueriesContext(connection) as queries:
            self.get_rcs()
        return [query['sql'] for query in queries]

    def count_queries(self):
        return len(self.get_queries())

    def test_queries_do_not_grow(self):
        self.create_rc('RIDE-1', self.segments[0])
        before = self.count_queries()
        for i, segment in enumerate(self.segments[1:], 2):
            self.create_rc(f'RIDE-{i}', segment)
        assert self.count_queries() == before

    def test_cleared_pile_not_queried(self):
        # the ticket's case: cleared events pile up on a segment that's active again
        self.create_rc('RIDE-3', self.segments[0])
        before = self.get_queries()
        for event_id in ('RIDE-91', 'RIDE-92'):
            self.create_rc(event_id, self.segments[0], 'Inactive')

        after = self.get_queries()

        assert len(after) == len(before)
        sql = ' '.join(after)
        assert "'RIDE-3'" in sql  # looked up by id for its first report and notes
        assert "'RIDE-91'" not in sql
        assert "'RIDE-92'" not in sql
