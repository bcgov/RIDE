import threading
import time

from django.contrib.auth import get_user_model
from django.db import connection, transaction
from django.test import TransactionTestCase

from apps.events.enums import EventType
from apps.events.models import Event


class TestConcurrentSaves(TransactionTestCase):
    ''' Overlapping saves of one event leave a single latest approved version '''

    def wait_until_blocked(self):
        for _ in range(100):
            with connection.cursor() as cursor:
                cursor.execute('SELECT pg_stat_clear_snapshot()')  # cached per transaction
                cursor.execute(
                    'SELECT count(*) FROM pg_stat_activity '
                    "WHERE datname = current_database() AND wait_event_type = 'Lock'"
                )
                if cursor.fetchone()[0]:
                    return
            time.sleep(.05)
        self.fail('second save never waited for the first')

    def test_one_latest_approved(self):
        user = get_user_model().objects.create_superuser(username='admin', password='pw')
        Event.objects.create(
            id='RIDE-1', user=user, event_type=EventType.ROAD_CONDITION, from_bulk=True, approved=True,
        )

        # both requests read the event before either saves it
        first, second = Event.current.get(id='RIDE-1'), Event.current.get(id='RIDE-1')
        second.additional = 'changed'  # unchanged saves add no version
        errors = []

        def save_second():
            try:
                second.save()
            except Exception as e:
                errors.append(e)
            finally:
                connection.close()

        thread = threading.Thread(target=save_second)
        with transaction.atomic():
            first.save()
            thread.start()
            self.wait_until_blocked()
        thread.join(10)

        self.assertEqual(errors, [])
        versions = Event.objects.filter(id='RIDE-1').order_by('version')
        self.assertEqual([e.version for e in versions], [0, 1, 2])
        self.assertEqual([e.latest for e in versions], [False, False, True])
        self.assertEqual([e.latest_approved for e in versions], [False, False, True])
