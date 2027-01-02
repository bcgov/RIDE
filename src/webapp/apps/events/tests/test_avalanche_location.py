from datetime import datetime, timedelta
from unittest.mock import Mock, patch
from zoneinfo import ZoneInfo

from django.contrib.auth import get_user_model
from django.contrib.gis.geos import GeometryCollection, LineString, MultiLineString, Point
from django.test import SimpleTestCase, TestCase
from rest_framework.exceptions import ValidationError

from apps.events.avalanche import (
    NO_AREA_MESSAGE, NO_END_MESSAGE, NO_POINT_MESSAGE, NO_START_MESSAGE, SAME_POINTS_MESSAGE,
    build_avalanche_location, end_tlids, find_route_tlids, line_between, overlapping_event, route_tlids,
)
from apps.events.enums import EventType
from apps.events.helpers import get_reconfirm_next_update
from apps.events.models import Event, RouteGeometry
from apps.organizations.models import ServiceArea
from apps.segments.models import AvalancheArea

ROAD = 'Highway 1'
WEST, MIDDLE, EAST = (-123.70, 48.80), (-123.69, 48.80), (-123.68, 48.80)


def area_point(point_id, name, coords, description='', tlid=None):
    location = {
        'name': ROAD,
        'coords': list(coords),
        'alias': 'Trans-Canada Hwy',
        'aliases': ['Trans-Canada Hwy', 'Island Hwy'],
        'nearby': [{'id': 'municipality', 'phrase': '1km North of Duncan'}],
        'candidates': [{'id': 'candidate', 'phrase': '2km North of Duncan'}],
        'timezone': 'America/Vancouver',
    }
    if tlid is not None:
        location['DIGITAL_ROAD_ATLAS_LINE_ID'] = tlid
    return {'id': point_id, 'name': name, 'description': description, 'location': location}


def route_response(tlids=None, ok=True):
    response = Mock(ok=ok)
    response.json.return_value = {'tlids': tlids or []}
    response.raise_for_status.side_effect = Exception('Bad Request')
    return response


class TestLineBetween(SimpleTestCase):
    ''' DBC22-7472: the stretch of an area's line between two of its points '''

    def coords(self, line):
        return [tuple(round(c, 6) for c in pair) for pair in line.coords]

    def test_slice_ends_are_projected_onto_the_line(self):
        line = LineString((0, 0), (100, 0), srid=3005)
        result = line_between(line, Point(30, -5, srid=3005), Point(70, 5, srid=3005))
        assert self.coords(result) == [(30, 0), (70, 0)]
        assert result.srid == 3005

    def test_keeps_vertices_between_the_points(self):
        line = LineString((0, 0), (100, 0), (100, 100), (0, 100), srid=3005)
        result = line_between(line, Point(50, -5, srid=3005), Point(50, 105, srid=3005))
        assert self.coords(result) == [(50, 0), (100, 0), (100, 100), (50, 100)]

    def test_bent_line_keeps_a_vertex_that_lies_on_an_earlier_part(self):
        # (50, 0) is 250m along the line, though it lies on the first part
        line = LineString((0, 0), (100, 0), (100, 50), (50, 50), (50, 0), (50, -50), srid=3005)
        result = line_between(line, Point(105, 25, srid=3005), Point(50, -40, srid=3005))
        assert self.coords(result) == [(100, 25), (100, 50), (50, 50), (50, 0), (50, -40)]

    def test_reversed_points_reverse_the_slice(self):
        line = LineString((0, 0), (100, 0), (100, 100), srid=3005)
        result = line_between(line, Point(100, 50, srid=3005), Point(50, 0, srid=3005))
        assert self.coords(result) == [(100, 50), (100, 0), (50, 0)]


class AvalancheLocationTestCase(TestCase):
    def setUp(self):
        self.user = get_user_model().objects.create_superuser(username='admin', password='pw')
        self.area = AvalancheArea(
            id='100000',
            name='Bear Pass',
            area=ServiceArea.objects.get(id=8),
            user=self.user,
            points=[
                area_point('start', 'American Creek', WEST, tlid=1),
                area_point('mid1', 'Dahlie Creek', MIDDLE, description='0.5km north of Bear River', tlid=2),
                area_point('end', 'Surprise Creek', EAST, tlid=3),
            ],
            # a bend south between the middle and the end
            geometry=LineString(WEST, MIDDLE, (-123.685, 48.799), EAST, srid=4326),
        )
        self.area.save()

        patcher = patch('apps.events.avalanche.requests.get', return_value=route_response([7, 8]))
        self.route_planner = patcher.start()
        self.addCleanup(patcher.stop)


class TestBuildAvalancheLocation(AvalancheLocationTestCase):
    ''' DBC22-7472: an event's location built from two points of an area '''

    def build(self, start_id='start', end_id='end', client_start=None):
        return build_avalanche_location(self.area, start_id, end_id, client_start)

    def assert_near(self, coords, expected):
        assert abs(coords[0] - expected[0]) < 1e-6, (coords, expected)
        assert abs(coords[1] - expected[1]) < 1e-6, (coords, expected)

    def test_geometry_has_start_end_and_line(self):
        geometry = self.build()['geometry']

        assert geometry['type'] == 'GeometryCollection'
        assert [member['type'] for member in geometry['geometries']] == ['Point', 'Point', 'LineString']
        start, end, line = geometry['geometries']
        assert start['coordinates'] == list(WEST)
        assert end['coordinates'] == list(EAST)
        self.assert_near(line['coordinates'][0], WEST)
        self.assert_near(line['coordinates'][-1], EAST)
        # the area's own vertices, bend included
        assert len(line['coordinates']) == 4
        self.assert_near(line['coordinates'][2], (-123.685, 48.799))

    def test_slice_between_midpoint_and_end(self):
        line = self.build('mid1', 'end')['geometry']['geometries'][2]['coordinates']
        assert len(line) == 3
        self.assert_near(line[0], MIDDLE)
        self.assert_near(line[-1], EAST)

    def test_reversed_order(self):
        location = self.build('end', 'mid1')
        start, end, line = location['geometry']['geometries']

        assert location['start']['point']['id'] == 'end'
        assert location['end']['point']['id'] == 'mid1'
        assert start['coordinates'] == list(EAST)
        assert end['coordinates'] == list(MIDDLE)
        self.assert_near(line['coordinates'][0], EAST)
        self.assert_near(line['coordinates'][1], (-123.685, 48.799))
        self.assert_near(line['coordinates'][-1], MIDDLE)

    def test_locations_copy_the_points(self):
        location = self.build('start', 'mid1')
        start, end = location['start'], location['end']

        assert start['name'] == ROAD
        assert start['coords'] == list(WEST)
        assert start['timezone'] == 'America/Vancouver'
        assert start['DIGITAL_ROAD_ATLAS_LINE_ID'] == 1
        assert start['point'] == {'id': 'start', 'name': 'American Creek', 'description': '', 'area': 'Bear Pass'}
        assert end['point'] == {
            'id': 'mid1', 'name': 'Dahlie Creek', 'description': '0.5km north of Bear River', 'area': 'Bear Pass',
        }
        assert 'candidates' not in start
        # the form's location fields
        assert start['useOther'] is False
        assert start['nearbyPending'] is False

    def test_timezone_from_coords_when_the_point_has_none(self):
        self.area.points[0]['location'].pop('timezone')
        self.area.points[1]['location']['timezone'] = ''
        self.area.points[1]['location']['coords'] = [-116.73, 51.26]  # Golden
        location = self.build('start', 'mid1')
        assert location['start']['timezone'] == 'America/Vancouver'
        assert location['end']['timezone'] == 'America/Edmonton'

    def test_phrase_without_description(self):
        nearby = self.build()['start']['nearby']
        assert nearby == [{'id': 'start-avalanche-start', 'source': 'avalanche', 'phrase': 'American Creek'}]

    def test_phrase_with_description(self):
        nearby = self.build('start', 'mid1')['end']['nearby']
        assert [n['phrase'] for n in nearby] == ['Dahlie Creek (0.5km north of Bear River)']

    def test_alias_kept_when_the_area_has_it(self):
        location = self.build(client_start={'alias': 'Island Hwy'})
        assert location['start']['alias'] == 'Island Hwy'
        assert location['start']['useAlias'] is True
        assert location['end']['alias'] is None

    def test_alias_dropped_when_the_area_lacks_it(self):
        assert self.build(client_start={'alias': 'Stewart Hwy'})['start']['alias'] is None

    def test_no_alias(self):
        assert self.build()['start']['alias'] is None
        assert self.build(client_start={'alias': None})['start']['alias'] is None

    def test_malformed_alias(self):
        assert self.build(client_start={'alias': ['Island Hwy']})['start']['alias'] is None
        assert self.build(client_start='Island Hwy')['start']['alias'] is None

    def test_tlids_from_the_route_planner(self):
        location = self.build()

        assert sorted(location['tlids']) == [1, 3, 7, 8]
        params = self.route_planner.call_args.kwargs['params']
        assert params['points'] == ','.join(str(c) for c in [*WEST, *EAST])
        assert self.route_planner.call_args.kwargs['timeout']

    def test_tlids_when_the_route_planner_fails(self):
        self.route_planner.return_value = route_response(ok=False)
        with self.assertLogs('apps.events.avalanche', 'ERROR'):
            assert sorted(self.build()['tlids']) == [1, 3]

        self.route_planner.side_effect = ConnectionError
        with self.assertLogs('apps.events.avalanche', 'ERROR'):
            assert sorted(self.build()['tlids']) == [1, 3]

    def test_tlids_without_road_atlas_ids(self):
        for point in self.area.points:
            del point['location']['DIGITAL_ROAD_ATLAS_LINE_ID']
        assert sorted(self.build()['tlids']) == [7, 8]

    def errors(self, *args, area=None):
        try:
            build_avalanche_location(area or self.area, *args)
        except ValidationError as e:
            return e.detail
        raise AssertionError('No ValidationError')

    def test_errors(self):
        assert self.errors(None, None) == {'avalanche_start': [NO_START_MESSAGE], 'avalanche_end': [NO_END_MESSAGE]}
        assert self.errors('start', 'start') == {'avalanche_end': [SAME_POINTS_MESSAGE]}
        assert self.errors('gone', 'end') == {'avalanche_start': [NO_POINT_MESSAGE]}
        assert self.errors('start', 'gone') == {'avalanche_end': [NO_POINT_MESSAGE]}

        with self.assertRaises(ValidationError) as raised:
            build_avalanche_location(None, 'start', 'end')
        assert raised.exception.detail == {'avalanche_area': [NO_AREA_MESSAGE]}


class TestRouteTlids(SimpleTestCase):
    ''' DBC22-7472: split out of Event._update_tlids '''

    def test_start_only_skips_the_route_planner(self):
        with patch('apps.events.avalanche.requests.get') as route_planner:
            assert route_tlids({'DIGITAL_ROAD_ATLAS_LINE_ID': 5, 'coords': [1, 2]}, None) == [5]
        route_planner.assert_not_called()

    def test_route_planner_failure_is_reported(self):
        start = {'DIGITAL_ROAD_ATLAS_LINE_ID': 5, 'coords': [1, 2]}
        end = {'DIGITAL_ROAD_ATLAS_LINE_ID': 6, 'coords': [3, 4]}
        with patch('apps.events.avalanche.requests.get', side_effect=ConnectionError):
            with self.assertLogs('apps.events.avalanche', 'ERROR'):
                assert find_route_tlids(start, end) is None
            with self.assertLogs('apps.events.avalanche', 'ERROR'):
                assert sorted(route_tlids(start, end)) == [5, 6]

        assert sorted(end_tlids(start, end)) == [5, 6]
        assert end_tlids({'coords': [1, 2]}, None) == []

    def test_update_tlids_saves_them(self):
        event = Mock(
            start={'DIGITAL_ROAD_ATLAS_LINE_ID': 5, 'coords': [1, 2]},
            end={'DIGITAL_ROAD_ATLAS_LINE_ID': 6, 'coords': [3, 4]},
        )
        with patch('apps.events.avalanche.requests.get', return_value=route_response([9])):
            Event._update_tlids(event)

        assert sorted(event.tlids) == [5, 6, 9]
        event.save.assert_called_once_with(force_update=True)


class TestOverlappingEvent(AvalancheLocationTestCase):
    ''' DBC22-7472: avalanche events in an area can't overlap '''

    def add_event(self, event_id, start_id, end_id, area_id='100000', status='Active', approved=True):
        points = {point['id']: point for point in self.area.points}
        start, end = points[start_id]['location']['coords'], points[end_id]['location']['coords']
        event = Event(
            id=event_id, user=self.user, event_type=EventType.INCIDENT, category='Avalanche',
            status=status, approved=approved,
            start={'name': ROAD, 'coords': start}, end={'name': ROAD, 'coords': end},
            geometry=GeometryCollection(Point(start), Point(end), LineString(start, end)),
            avalanche_area=area_id, avalanche_start=start_id, avalanche_end=end_id,
        )
        event.save()
        return event

    def test_same_section(self):
        self.add_event('RIDE-1', 'start', 'end')
        assert overlapping_event(self.area, 'mid1', 'start').id == 'RIDE-1'

    def test_shared_point(self):
        self.add_event('RIDE-1', 'start', 'mid1')
        assert overlapping_event(self.area, 'end', 'mid1').id == 'RIDE-1'

    def test_separate_sections(self):
        self.area.points.append(area_point('end2', 'Past Surprise', (-123.67, 48.80)))
        self.area.geometry = LineString(WEST, MIDDLE, EAST, (-123.67, 48.80), srid=4326)
        self.add_event('RIDE-1', 'start', 'mid1')
        assert overlapping_event(self.area, 'end', 'end2') is None

    def test_cleared_event(self):
        self.add_event('RIDE-1', 'start', 'end', status='Inactive')
        assert overlapping_event(self.area, 'start', 'end') is None

    def test_pending_change(self):
        self.add_event('RIDE-1', 'start', 'end', approved=False)
        assert overlapping_event(self.area, 'start', 'end').id == 'RIDE-1'

    def test_clear_requested(self):
        # a clear awaiting approval leaves the approved version active
        event = self.add_event('RIDE-1', 'start', 'end')
        event.status = 'Inactive'
        event.approved = False
        event.save()
        assert Event.objects.get(id='RIDE-1', latest=True).status == 'Inactive'
        assert overlapping_event(self.area, 'start', 'mid1').id == 'RIDE-1'

    def test_never_itself(self):
        self.add_event('RIDE-1', 'start', 'end')
        assert overlapping_event(self.area, 'start', 'end', exclude_id='RIDE-1') is None

    def test_other_area(self):
        self.add_event('RIDE-1', 'start', 'end', area_id='100001')
        assert overlapping_event(self.area, 'start', 'end') is None

    def test_removed_point_placed_by_the_event_location(self):
        event = self.add_event('RIDE-1', 'start', 'mid1')
        Event.objects.filter(uuid=event.uuid).update(avalanche_end='gone')
        assert overlapping_event(self.area, 'mid1', 'end').id == 'RIDE-1'


class TestReconfirmNextUpdate(SimpleTestCase):
    ''' DBC22-7472: Reconfirm moves Next update forward, as the form's getLater '''

    def assert_later(self, severity, hours):
        before = datetime.now(tz=ZoneInfo('America/Vancouver')).replace(microsecond=0)
        result = get_reconfirm_next_update(severity)
        after = datetime.now(tz=ZoneInfo('America/Vancouver'))
        assert before + timedelta(hours=hours) <= result <= after + timedelta(hours=hours)
        assert result.microsecond == 0  # the form can't send them back

    def test_major(self):
        self.assert_later('Major', 1)

    def test_minor(self):
        self.assert_later('Minor', 3)

    def test_other(self):
        assert get_reconfirm_next_update(None) is None
        assert get_reconfirm_next_update('') is None


class TestRouteProjection(TestCase):
    ''' DBC22-7472: starts named "Highway 1", as area points are, project onto route 1 '''

    def setUp(self):
        self.user = get_user_model().objects.create_superuser(username='admin', password='pw')

    def save_event(self, name):
        event = Event(id=f'RIDE-{name}', user=self.user, event_type=EventType.INCIDENT,
                      start={'name': name, 'coords': list(EAST)})
        event.save()
        return event.route_projection

    def test_highway_and_hwy_names(self):
        RouteGeometry.objects.create(id='1', routes=MultiLineString(LineString(WEST, EAST)))
        assert self.save_event('Highway 1') > 0
        assert self.save_event('Hwy 1') == self.save_event('Highway 1')

    def test_empty_route_geometry(self):
        RouteGeometry.objects.create(id='1', routes=MultiLineString())
        assert self.save_event('Highway 1') == 0
