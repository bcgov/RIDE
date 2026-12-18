from datetime import datetime, timezone
import os
import re
from unittest.mock import patch

from django.core.management import CommandError, call_command
from django.test import TestCase

from apps.events.management.commands.import_open511 import (
    SOURCES,
    build_versions,
    enabled_sources,
    number_versions,
    resolve_lookups,
)
from apps.events.models import ExportedEvent

VERSIONING_FIELDS = ['version', 'latest', 'latest_approved', 'created']


def history_row(number, **kwargs):
    ''' A row as returned by op5_query, the nth in the history of an event '''

    return {
        'event_hist_id': number,
        'source_id': 'DBC-1',
        'effective_date': datetime(2024, 3, number, 12, 5),
        'ivr_message': None,
        'description': f'Description {number}',
        'created_time': datetime(2024, 3, 1, 12),
        'updated_time': datetime(2024, 3, number, 12),
        'previous_updated_time': None,
        'loaded_in_bulk': False,
        'type': 3,
        'severity': 1,
        'status': 1,
        'last_update_userid': 'IDIR__A',
        'last_publish_userid': 'IDIR__A',
        'service_area_number': 4,
        'geometry': 'LINESTRING(-123.123456 49.1, -123.2 49.2, -123.3 49.1)',
        'direction': 7,
        'state': 1,
        'road': 1,
        'cause': 4,
        'district': 1,
        'schedule': [[1, 480, 1020], [2, 480, 1020]],
        'start_datetime': datetime(2024, 3, 1, 12),
        'end_datetime': None,
        'timezone': 'America/Vancouver',
        'schedule_timezone': 'America/Vancouver',
        **kwargs,
    }


class ImportOpen511Test(TestCase):

    def versions(self, *rows):
        return [version for row in rows for version in build_versions(resolve_lookups(row))]

    @patch.dict(SOURCES['DIT'], approvals=True, user='last_update_userid')
    def test_numbering_matches_saving_one_at_a_time(self):
        rows = [
            {'number': 1, 'last_publish_userid': 'IDIR__B'},
            {'number': 2, 'created_time': datetime(2024, 3, 2, 12)},
            {'number': 3, 'status': 2},
        ]

        for version in self.versions(*(history_row(**row) for row in rows)):
            version.save()
        saved = list(ExportedEvent.objects.order_by('version').values(*VERSIONING_FIELDS))
        ExportedEvent.objects.all().delete()

        ExportedEvent.objects.bulk_create(
            number_versions(self.versions(*(history_row(**row) for row in rows))))
        numbered = list(ExportedEvent.objects.order_by('version').values(*VERSIONING_FIELDS))

        self.assertEqual(len(saved), 4)
        self.assertEqual(numbered, saved)

    @patch.dict(SOURCES['DIT'], approvals=True, user='last_update_userid')
    def test_approval_by_another_user_adds_a_version(self):
        author, approver = number_versions(self.versions(history_row(1, last_publish_userid='IDIR__B')))

        self.assertEqual((author.user, author.approved), ('IDIR__A', False))
        self.assertEqual((approver.user, approver.approved), ('IDIR__B', True))
        self.assertFalse(author.latest_approved)
        self.assertTrue(approver.latest_approved)

    def test_dit_publisher_is_the_user(self):
        event, = self.versions(history_row(2, last_publish_userid='IDIR__B'))

        self.assertEqual((event.user, event.approved), ('IDIR__B', True))
        self.assertEqual(event.last_updated, datetime(2024, 3, 2, 20, tzinfo=timezone.utc))
        self.assertEqual(event.meta['last_update_userid'], 'IDIR__A')

    def test_road_state_can_be_saved(self):
        ExportedEvent.objects.bulk_create(number_versions(self.versions(history_row(1))))

        self.assertEqual(
            ExportedEvent.objects.get().impacts,
            [{'id': 7, 'label': 'Closed', 'closed': True}])

    def test_times_are_local_to_the_event(self):
        event, = self.versions(history_row(
            1, type=1, timezone='America/Dawson Creek', schedule_timezone='America/Dawson Creek',
            created_time=datetime(2024, 1, 10, 9), updated_time=datetime(2024, 1, 10, 10),
            start_datetime=datetime(2024, 1, 11, 7), end_datetime=datetime(2024, 1, 11, 17)))

        # UTC-7, where Vancouver would be UTC-8
        self.assertEqual(event.created, datetime(2024, 1, 10, 16, tzinfo=timezone.utc))
        self.assertEqual(event.last_updated, datetime(2024, 1, 10, 17, tzinfo=timezone.utc))
        self.assertEqual(event.start_time, datetime(2024, 1, 11, 14, tzinfo=timezone.utc))
        self.assertEqual(event.end_time, datetime(2024, 1, 12, 0, tzinfo=timezone.utc))

    def test_closing_and_reopening_use_the_time_recorded_in_vancouver(self):
        for status, expected in {2: 'Inactive', 1: 'Active'}.items():
            event, = self.versions(history_row(
                2, status=status, timezone='America/Dawson Creek',
                updated_time=datetime(2024, 1, 10, 10), previous_updated_time=datetime(2024, 1, 10, 10),
                effective_date=datetime(2024, 1, 12, 8)))

            self.assertEqual(event.status, expected)
            self.assertEqual(event.last_updated, datetime(2024, 1, 12, 16, tzinfo=timezone.utc))

    def test_going_back_to_an_older_update_uses_the_time_recorded(self):
        event, = self.versions(history_row(
            3, updated_time=datetime(2024, 1, 10, 10), previous_updated_time=datetime(2024, 1, 11, 7),
            effective_date=datetime(2024, 1, 11, 15)))

        self.assertEqual(event.last_updated, datetime(2024, 1, 11, 23, tzinfo=timezone.utc))

    def test_event_types(self):
        for open511, ride in {1: 'Planned event', 2: 'Planned event', 3: 'Incident',
                              4: 'ROAD_CONDITION', 5: 'ROAD_CONDITION'}.items():
            event, = self.versions(history_row(1, type=open511))
            self.assertEqual(event.event_type, ride)
            self.assertEqual(event.start_time is not None, ride == 'Planned event')

    def test_automated_road_conditions_are_not_approvals(self):
        event, = self.versions(history_row(
            1, source_id='DBCRCON-1', type=5, last_update_userid='SituationAggregator', last_publish_userid='BCeID__B'))

        self.assertEqual((event.user, event.approved), ('BCeID__B', True))
        self.assertEqual(event.last_updated, datetime(2024, 3, 1, 20, tzinfo=timezone.utc))
        self.assertEqual(event.meta['last_update_userid'], 'SituationAggregator')

    def test_legacy_publisher_is_the_user(self):
        event, = self.versions(history_row(2, source_id='123', last_publish_userid='IDIR__B'))

        self.assertEqual((event.user, event.approved), ('IDIR__B', True))

    def test_ride_updater_is_the_user(self):
        event, = self.versions(history_row(2, source_id='RIDE-1', last_publish_userid='IDIR__B'))

        self.assertEqual((event.user, event.approved), ('IDIR__A', True))

    def test_rows_loaded_in_bulk_use_updated_time(self):
        event, = self.versions(history_row(
            2, source_id='123', loaded_in_bulk=True, effective_date=datetime(2018, 10, 31, 3),
            updated_time=datetime(2012, 1, 10, 10), previous_updated_time=datetime(2012, 1, 10, 10)))

        self.assertEqual(event.last_updated, datetime(2012, 1, 10, 18, tzinfo=timezone.utc))

    def test_planned_event_without_a_start(self):
        event, = self.versions(history_row(1, type=1, start_datetime=None))

        self.assertIsNone(event.start_time)

    def test_missing_values_can_be_saved(self):
        ExportedEvent.objects.bulk_create(number_versions(self.versions(
            history_row(1, description=None, service_area_number=None))))

        event = ExportedEvent.objects.get()
        self.assertEqual((event.description, event.service_area), ('', 0))


class SourcesTest(TestCase):

    def test_each_source_id_belongs_to_one_source(self):
        for source_id, expected in {
            'DBC-123': ['DIT'], 'DBCRCON-123': ['DBCRCON'], 'RTMC_123': ['RTMC'],
            '123': ['LEGACY'], '-123': ['LEGACY'], '-100002': [], 'RIDE-123': ['RIDE'],
        }.items():
            matches = [name for name, source in SOURCES.items() if re.search(source['pattern'], source_id)]
            self.assertEqual(matches, expected)

    def test_only_enabled_sources_are_imported(self):
        with patch.dict(SOURCES['DIT'], enabled=False), patch.dict(SOURCES['LEGACY'], enabled=True):
            self.assertNotIn('DIT', enabled_sources())
            self.assertIn('LEGACY', enabled_sources())

    def test_nothing_enabled_is_an_error(self):
        with patch.dict(SOURCES, clear=True), self.assertRaisesMessage(CommandError, 'No sources are enabled'):
            call_command('import_open511')

    def test_no_database_is_an_error(self):
        with patch.dict(os.environ), self.assertRaisesMessage(CommandError, 'No Open511 database given'):
            os.environ.pop('OPEN511_IMPORT_DSN', None)
            call_command('import_open511')
