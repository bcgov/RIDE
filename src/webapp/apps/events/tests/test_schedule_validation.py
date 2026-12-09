from unittest.mock import patch

from django.contrib.auth import get_user_model
from django.test import TestCase
from rest_framework.test import APIRequestFactory

from apps.events.enums import EventType
from apps.events.models import Event
from apps.events.serializers import EventSerializer, schedule_problems

PLANNED = 'Planned event'
WEEKDAYS = ['mon', 'tue', 'wed', 'thu', 'fri']


def schedule(days, start='09:00', end='17:00', all_day=False):
    ''' A schedule as the event form sends it '''
    data = {
        'id': '-'.join(days), 'type': 'week', 'allDay': all_day,
        'startTime': None if all_day else start, 'endTime': None if all_day else end,
    }
    for day in ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']:
        data[day] = day in days
    return data


class TestScheduleProblems(TestCase):
    ''' DBC22-7472: the same rules as events/forms/schedules.js '''

    def test_valid_schedules(self):
        assert schedule_problems([]) == []
        assert schedule_problems([
            schedule(WEEKDAYS),
            schedule(['sat', 'sun'], all_day=True),
        ]) == ['', '']

    def test_no_days(self):
        assert schedule_problems([schedule([])]) == ['Select at least one day']

    def test_missing_times(self):
        assert schedule_problems([
            schedule(['mon'], start=None),
            schedule(['tue'], end=''),
        ]) == ['Set when it begins and ends', 'Set when it begins and ends']

    def test_all_day_needs_no_times(self):
        assert schedule_problems([schedule(['mon'], all_day=True)]) == ['']

    def test_unreadable_time(self):
        assert schedule_problems([schedule(['mon'], start='9am')]) == ['Enter times as HH:MM']
        assert schedule_problems([schedule(['mon'], end='25:00')]) == ['Enter times as HH:MM']
        # open511.py reads schedule times as '%H:%M' only
        assert schedule_problems([schedule(['mon'], end='17:00:00')]) == ['Enter times as HH:MM']

    def test_same_time(self):
        assert schedule_problems([schedule(['mon'], start='09:00', end='09:00')]) == [
            'Begins and ends can’t be the same time',
        ]

    def test_invalid_schedule_does_not_overlap_others(self):
        assert schedule_problems([
            schedule(['mon'], start='09:00', end='09:00'),
            schedule(['mon'], start='12:00', end='13:00'),
        ]) == ['Begins and ends can’t be the same time', '']

    def test_overlap_same_day(self):
        assert schedule_problems([
            schedule(WEEKDAYS, '09:00', '17:00'),
            schedule(['wed', 'sat'], '16:00', '18:00'),
        ]) == ['Overlaps schedule 2 on Wednesday', 'Overlaps schedule 1 on Wednesday']

    def test_touching_times_do_not_overlap(self):
        assert schedule_problems([
            schedule(['mon'], '09:00', '12:00'),
            schedule(['mon'], '12:00', '17:00'),
        ]) == ['', '']

    def test_overnight_spill(self):
        # Monday 10 PM to 6 AM runs into Tuesday morning
        assert schedule_problems([
            schedule(['mon'], '22:00', '06:00'),
            schedule(['tue'], '05:00', '07:00'),
        ]) == ['Overlaps schedule 2 on Monday', 'Overlaps schedule 1 on Tuesday']

        assert schedule_problems([
            schedule(['mon'], '22:00', '06:00'),
            schedule(['tue'], '06:00', '07:00'),
        ]) == ['', '']

    def test_sunday_wraps_to_monday(self):
        assert schedule_problems([
            schedule(['sun'], '22:00', '06:00'),
            schedule(['mon'], '05:00', '07:00'),
        ]) == ['Overlaps schedule 2 on Sunday', 'Overlaps schedule 1 on Monday']

    def test_all_day_overlaps_timed(self):
        assert schedule_problems([
            schedule(['sat', 'sun'], all_day=True),
            schedule(['sun'], '10:00', '12:00'),
            schedule(['mon'], '10:00', '12:00'),
        ]) == ['Overlaps schedule 2 on Sunday', 'Overlaps schedule 1 on Sunday', '']

    def test_lists_every_other_schedule_and_day(self):
        assert schedule_problems([
            schedule(WEEKDAYS, all_day=True),
            schedule(['mon'], '10:00', '12:00'),
            schedule(['fri'], '10:00', '12:00'),
        ]) == [
            'Overlaps schedule 2, 3 on Monday, Friday',
            'Overlaps schedule 1 on Monday',
            'Overlaps schedule 1 on Friday',
        ]


class TestEventScheduleValidation(TestCase):
    ''' DBC22-7472: the server blocks bad schedules on planned events only '''

    def setUp(self):
        # local .env may enable toolbar; it renders even on json and needs djdt urls
        patcher = patch('config.settings.django.SHOW_DEBUG_TOOLBAR', False)
        patcher.start()
        self.addCleanup(patcher.stop)

        self.user = get_user_model().objects.create_superuser(username='admin', password='pw')
        self.request = APIRequestFactory().post('/api/events')
        self.request.user = self.user

    def errors(self, event_type, schedules, instance=None):
        data = {'timing': {'schedules': schedules}}
        if event_type is not None:
            data['type'] = event_type
            data['location'] = {'start': {'name': 'Highway 1'}}
        serializer = EventSerializer(
            instance, data=data, partial=instance is not None, context={'request': self.request},
        )
        serializer.is_valid()
        return serializer.errors

    def test_planned_event_errors_by_schedule(self):
        errors = self.errors(PLANNED, [
            schedule(WEEKDAYS),
            schedule([]),
            schedule(['mon'], '16:00', '18:00'),
        ])
        assert errors['schedules'] == [
            'Schedule 1: Overlaps schedule 3 on Monday',
            'Schedule 2: Select at least one day',
            'Schedule 3: Overlaps schedule 1 on Monday',
        ]

    def test_planned_event_valid_schedules(self):
        errors = self.errors(PLANNED, [schedule(WEEKDAYS), schedule(['sat', 'sun'], all_day=True)])
        assert 'schedules' not in errors

    def test_other_event_types_not_checked(self):
        errors = self.errors(EventType.INCIDENT, [schedule([]), schedule(['mon'], '09:00', '09:00')])
        assert 'schedules' not in errors

    def test_partial_update_uses_saved_event_type(self):
        event = Event.objects.create(
            id='RIDE-1', user=self.user, event_type=PLANNED, status='Active',
            approved=True, latest=True,
        )
        errors = self.errors(None, [schedule(['mon'], '09:00', '09:00')], instance=event)
        assert errors['schedules'] == ['Schedule 1: Begins and ends can’t be the same time']

    def test_api_rejects_overlap(self):
        event = Event.objects.create(
            id='RIDE-2', user=self.user, event_type=PLANNED, status='Active',
            approved=True, latest=True,
        )
        self.client.force_login(self.user)
        response = self.client.patch(
            f'/api/events/{event.id}',
            {'timing': {'schedules': [schedule(['sun'], '22:00', '06:00'), schedule(['mon'], '05:00', '07:00')]}},
            content_type='application/json',
        )
        assert response.status_code == 400
        assert response.json() == {'schedules': [
            'Schedule 1: Overlaps schedule 2 on Sunday',
            'Schedule 2: Overlaps schedule 1 on Monday',
        ]}
