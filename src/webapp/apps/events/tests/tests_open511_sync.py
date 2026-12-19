import json
from datetime import datetime
from pathlib import Path
from unittest.mock import Mock, patch
from zoneinfo import ZoneInfo

import structlog
from django.contrib.auth import get_user_model
from django.contrib.gis.geos import GeometryCollection, LineString, Point
from django.test import TestCase, override_settings
from allauth.socialaccount.models import SocialAccount
from requests.exceptions import ConnectionError
from rest_framework.exceptions import ValidationError

from apps.events.enums import Situation
from apps.events.open511 import (
    OPEN511_SYNC_FAILURES,
    OPEN511_SYNC_SUCCESSES,
    build_event_payload,
    build_open511_schedule,
    process_open511_queue,
    send_open511_data,
    queue_open511_data_sync,
)
from apps.events.models import Event, Open511SyncQueue, TrafficImpact
from apps.organizations.models import ServiceArea
from apps.shared.tests.utils import capture, events

class TestOpen511Sync(TestCase):
    def setUp(self):
        super().setUp()
        base = Path(__file__).parents[1] / "test_data"

        self.patch_payload = json.loads((base / "patch_1_event.json").read_text())
        self.post_payload = json.loads((base / "post_2_new_events.json").read_text())

        user_model = get_user_model()
        self.user = user_model.objects.create_user(
            username="vcschuni",
            email="v@x.com",
            password="pw",
        )
        TrafficImpact.objects.create(id=999, label="Closed", order=1, closed=True)

    def _parse_dt(self, value):
        dt = datetime.fromisoformat(value)
        return dt if dt.tzinfo else dt.replace(tzinfo=ZoneInfo("America/Vancouver"))

    def _failure_count(self):
        return OPEN511_SYNC_FAILURES.collect()[0].samples[0].value

    def _success_count(self):
        return OPEN511_SYNC_SUCCESSES.collect()[0].samples[0].value

    def _approved_event(self):
        service_area = ServiceArea.objects.create(id=1, name="Lower Mainland", sortingOrder=1, parent=None)
        return self._make_event(self.post_payload["events"][0], service_area)

    def test_metrics_endpoint_is_public_and_exposes_open511_counter(self):
        response = self.client.get("/metrics")

        self.assertEqual(response.status_code, 200)
        self.assertContains(response, "ride_open511_sync_failures_total")
        self.assertContains(response, "ride_open511_sync_successes_total")

    def _make_event(self, payload, service_area, situation=0):
        geography = payload["geography"]
        if geography["type"] == "Point":
            shape = Point(*geography["coordinates"])
        else:
            shape = LineString(*geography["coordinates"])
        geometry = GeometryCollection(shape)

        road = payload["roads"][0]
        schedule_interval = payload["schedule"]["intervals"][0]
        start_s, end_s = schedule_interval.split("/")
        start_time = self._parse_dt(start_s) if start_s else None
        end_time = self._parse_dt(end_s) if end_s else None

        event_type = {
            "INCIDENT": "Incident",
            "CONSTRUCTION": "Planned event",
            "ROAD_CONDITION": "ROAD_CONDITION",
        }[payload["event_type"]]
        severity = {
            "MAJOR": "Major",
            "MINOR": "Minor",
            "CLOSURE": "Closure",
        }[payload["severity"]]
        status = "Inactive" if payload["status"] == "INACTIVE" else "Active"

        event = Event.objects.create(
            id=payload["id"],
            approved=True,
            latest=True,
            latest_approved=True,
            user=self.user,
            event_type=event_type,
            status=status,
            severity=severity,
            category="Road Maintenance" if "ROAD_MAINTENANCE" in payload["event_subtypes"] else "Collision",
            situation=situation,
            direction={
                "E": "Eastbound",
                "W": "Westbound",
                "N": "Northbound",
                "S": "Southbound",
                "BOTH": "Both directions",
            }[road["direction"]],
            start={
                "name": road["name"],
                "other": road.get("from"),
                "coords": geography["coordinates"] if geography["type"] == "Point" else geography["coordinates"][0],
                "ROAD_NAME_ALIAS1": road["name"],
                "ROAD_NAME_FULL": road.get("from"),
            },
            end={"name": road["name"], "other": road.get("to"), "coords": geography["coordinates"][-1]} if road.get("to") else None,
            impacts=[{"id": 999}] if road.get("state") == "CLOSED" else [],
            delay_amount=int((road.get("+delay", "0 minutes").split(" ")[0])) if road.get("+delay") else 0,
            delay_unit="minutes",
            additional=road.get("+detour"),
            start_time=start_time,
            end_time=end_time,
            geometry=geometry,
            service_area=service_area,
            meta={
                "source": {
                    "headline": payload["headline"],
                    "description": payload["description"],
                }
            },
        )
        Event.objects.filter(uuid=event.uuid).update(
            created=self._parse_dt(payload["created"]),
            last_updated=self._parse_dt(payload["updated"]),
        )
        event.refresh_from_db()
        return event

    def _normalize(self, payload):
        normalized = json.loads(json.dumps(payload))
        for evt in normalized.get("events", []):
            evt.pop("midpoint_longitude", None)
            evt.pop("midpoint_latitude", None)
            evt.pop("service_area_number", None)
            evt.pop("created", None)
            evt.pop("updated", None)
            evt.pop("event_subtypes", None)
            evt.pop("event_type", None)
            evt.pop("description", None)
            evt.pop("+ivr_message", None)
            evt.pop("headline", None)
            evt.pop("last_update_userid", None)
            evt.pop("last_publish_userid", None)
            roads = evt.get("roads", [])
            if roads:
                roads[0].pop("to", None)
        return normalized

    def test_post_payload(self):
        sa1 = ServiceArea.objects.create(id=1, name="Lower Mainland", sortingOrder=1, parent=None)
        sa2 = ServiceArea.objects.create(id=2, name="Thompson-Nicola", sortingOrder=2, parent=None)

        e1 = self._make_event(self.post_payload["events"][0], sa1)
        e2 = self._make_event(
            self.post_payload["events"][1],
            sa2,
            situation=Situation.ROAD_MAINTENANCE,
        )

        payload = {"events": [build_event_payload(e1), build_event_payload(e2)]}

        assert payload["events"][0]["event_type"] == "INCIDENT"
        assert payload["events"][1]["event_type"] == "CONSTRUCTION"
        assert payload["events"][0]["event_subtypes"] == ["HAZARD"]
        assert payload["events"][1]["event_subtypes"] == ["ROAD_MAINTENANCE", "PLANNED_EVENT"]
        assert payload["events"][0]["headline"] == "Incident"

        e1.situation = Situation.DEBRIS_IN_WATER
        assert build_event_payload(e1)["event_subtypes"] == []
        assert payload["events"][1]["headline"] == "Planned event"

        # DBC22-7081: Open511 description must use the IVR message (includes locations)
        assert payload["events"][0]["description"] == payload["events"][0]["+ivr_message"]
        assert payload["events"][1]["description"] == payload["events"][1]["+ivr_message"]
        assert "Last update:" in payload["events"][0]["description"]
        assert "Last update:" in payload["events"][1]["description"]

        expected = self._normalize(self.post_payload)
        for evt, event in zip(expected["events"], (e1, e2)):
            evt["schedule"] = build_open511_schedule(event)
            # geometry simplified/rounded on save
            evt["geography"]["coordinates"] = json.loads(json.dumps(event.geometry[0].coords))
        assert self._normalize(payload) == expected

    def test_payload_uses_username_from_social_account_claims(self):
        event = self._approved_event()
        SocialAccount.objects.create(
            user=self.user,
            provider="keycloak",
            uid="oidc-user-1",
            extra_data={"userinfo": {"idir_username": "testuser"}},
        )

        with override_settings(EVENT_PREFIX="TEST"):
            payload = build_event_payload(event)

        self.assertEqual(payload["last_update_userid"], "TEST_testuser")

    def test_failed_sync_increments_failure_counter(self):
        event = self._approved_event()
        failure_count = self._failure_count()

        with override_settings(OPEN511_API_URL="https://open511.example", OPEN511_API_KEY="test-key"):
            with patch("apps.events.open511.requests.post", return_value=Mock(status_code=400, text="Bad Request")):
                with self.assertRaises(ValidationError):
                    send_open511_data(event)

        self.assertEqual(self._failure_count(), failure_count + 1)

    def test_request_exception_increments_failure_counter(self):
        event = self._approved_event()
        failure_count = self._failure_count()

        with override_settings(OPEN511_API_URL="https://open511.example", OPEN511_API_KEY="test-key"):
            with patch("apps.events.open511.requests.post", side_effect=ConnectionError):
                with self.assertRaises(ConnectionError):
                    send_open511_data(event)

        self.assertEqual(self._failure_count(), failure_count + 1)

    def test_successful_sync_increments_success_counter_only(self):
        event = self._approved_event()
        failure_count = self._failure_count()
        success_count = self._success_count()
        response = Mock(status_code=200)
        response.json.return_value = {"success": True}

        with override_settings(OPEN511_API_URL="https://open511.example", OPEN511_API_KEY="test-key"):
            with patch("apps.events.open511.requests.post", return_value=response):
                send_open511_data(event)

        self.assertEqual(self._failure_count(), failure_count)
        self.assertEqual(self._success_count(), success_count + 1)

    def test_missing_configuration_does_not_increment_failure_counter(self):
        event = self._approved_event()
        failure_count = self._failure_count()

        with override_settings(OPEN511_API_URL="", OPEN511_API_KEY=""):
            with patch("apps.events.open511.requests.post") as mock_post:
                self.assertIsNone(send_open511_data(event))

        mock_post.assert_not_called()
        self.assertEqual(self._failure_count(), failure_count)

    def _ok_response(self):
        response = Mock(status_code=200)
        response.json.return_value = {"success": True}
        return response

    def _new_version(self, event):
        version = Event.objects.get(pk=event.pk)
        version.severity = "Major" if event.severity != "Major" else "Minor"
        version.save()
        return version

    def test_sync_queues_without_sending(self):
        event = self._approved_event()

        with override_settings(OPEN511_API_URL="https://open511.example", OPEN511_API_KEY="test-key"):
            with patch("apps.events.open511.requests.post") as mock_post:
                queue_open511_data_sync(event)

        mock_post.assert_not_called()
        item = Open511SyncQueue.objects.get()
        assert item.event == event
        assert item.event_key == event.id
        assert item.previous is None

    def test_sync_skips_unapproved_and_unconfigured(self):
        event = self._approved_event()

        with override_settings(OPEN511_API_URL="", OPEN511_API_KEY=""):
            queue_open511_data_sync(event)

        event.approved = False
        with override_settings(OPEN511_API_URL="https://open511.example", OPEN511_API_KEY="test-key"):
            queue_open511_data_sync(event)

        assert not Open511SyncQueue.objects.exists()

    def test_sync_replaces_queued_row_with_latest_version(self):
        event = self._approved_event()

        with override_settings(OPEN511_API_URL="https://open511.example", OPEN511_API_KEY="test-key"):
            queue_open511_data_sync(event)
            Open511SyncQueue.objects.update(attempts=2)
            latest = self._new_version(event)
            queue_open511_data_sync(latest)

        item = Open511SyncQueue.objects.get()
        assert item.event == latest
        assert item.previous is None  # Open511 never received the replaced version
        assert item.attempts == 0

    def test_sync_bases_new_row_on_last_approved_version(self):
        event = self._approved_event()
        latest = self._new_version(event)

        with override_settings(OPEN511_API_URL="https://open511.example", OPEN511_API_KEY="test-key"):
            queue_open511_data_sync(latest)

        item = Open511SyncQueue.objects.get()
        assert item.event == latest
        assert item.previous == event

    def test_process_queue_removes_sent_rows(self):
        event = self._approved_event()

        with override_settings(OPEN511_API_URL="https://open511.example", OPEN511_API_KEY="test-key"):
            queue_open511_data_sync(event)
            with patch("apps.events.open511.requests.post", return_value=self._ok_response()) as mock_post:
                process_open511_queue()

        mock_post.assert_called_once()
        assert not Open511SyncQueue.objects.exists()

    def test_process_queue_patches_against_previous(self):
        event = self._approved_event()
        latest = self._new_version(event)

        with override_settings(OPEN511_API_URL="https://open511.example", OPEN511_API_KEY="test-key"):
            queue_open511_data_sync(latest)
            with patch("apps.events.open511.requests.post") as mock_post, \
                    patch("apps.events.open511.requests.patch", return_value=self._ok_response()) as mock_patch:
                process_open511_queue()

        mock_post.assert_not_called()
        assert "severity" in mock_patch.call_args.kwargs["json"]["events"][0]
        assert not Open511SyncQueue.objects.exists()

    def test_process_queue_failure_keeps_row_and_continues(self):
        sa = ServiceArea.objects.create(id=1, name="Lower Mainland", sortingOrder=1, parent=None)
        failing = self._make_event(self.post_payload["events"][0], sa)
        passing = self._make_event(self.post_payload["events"][1], sa)

        def post(url, json, **kwargs):
            if json["events"][0]["id"] == failing.id:
                raise ConnectionError("refused")
            return self._ok_response()

        with override_settings(OPEN511_API_URL="https://open511.example", OPEN511_API_KEY="test-key"):
            # as if saved in a request: the sync's lines carry its ids
            with structlog.contextvars.bound_contextvars(request_id="request-1", user_id=self.user.pk):
                queue_open511_data_sync(failing)
            queue_open511_data_sync(passing)
            with patch("apps.events.open511.requests.post", side_effect=post):
                with capture() as logs:
                    result = process_open511_queue()

        item = Open511SyncQueue.objects.get()
        assert item.event == failing
        assert item.attempts == 1
        assert result == {"synced": 1, "failed": 1}

        [failed] = events(logs, "open511_sync_failed")
        assert "refused" in failed["error"]
        assert (failed["event_id"], failed["request_id"], failed["user_id"]) == (failing.id, "request-1", self.user.pk)
        [call] = events(logs, "external_request_failed")
        assert (call["service"], call["url"], call["request_id"]) == ("open511", "https://open511.example", "request-1")
        [synced] = events(logs, "open511_synced")
        assert synced["event_id"] == passing.id
        assert "request_id" not in synced

    def test_process_queue_keeps_row_replaced_during_send(self):
        event = self._approved_event()
        replaced = {}

        def post(url, json, **kwargs):
            replaced["latest"] = self._new_version(event)
            queue_open511_data_sync(replaced["latest"])
            return self._ok_response()

        with override_settings(OPEN511_API_URL="https://open511.example", OPEN511_API_KEY="test-key"):
            queue_open511_data_sync(event)
            with patch("apps.events.open511.requests.post", side_effect=post):
                process_open511_queue()

        item = Open511SyncQueue.objects.get()
        assert item.event == replaced["latest"]
        assert item.previous == event

    def test_patch_payload(self):
        sa = ServiceArea.objects.create(id=1, name="Lower Mainland District", sortingOrder=1, parent=None)
        patch_event = self.patch_payload["events"][0]

        event = Event.objects.create(
            id=patch_event["id"],
            approved=True,
            latest=True,
            latest_approved=True,
            user=self.user,
            event_type="Incident",
            status="Active",
            severity="Major",
            category="Collision",
            direction="Both directions",
            start={
                "name": patch_event["roads"][0]["name"],
                "other": patch_event["roads"][0]["from"],
                "coords": [-123.03, 49.27],
                "ROAD_NAME_ALIAS1": patch_event["roads"][0]["name"],
                "ROAD_NAME_FULL": patch_event["roads"][0]["from"],
            },
            impacts=[],
            geometry=GeometryCollection(Point(-123.03, 49.27)),
            service_area=sa,
            meta={"source": {"headline": patch_event["headline"], "description": "x"}},
        )
        Event.objects.filter(uuid=event.uuid).update(
            created=self._parse_dt(patch_event["created"]),
            last_updated=self._parse_dt(patch_event["updated"]),
        )
        event.refresh_from_db()

        built = build_event_payload(event)
        payload = {
            "events": [{
                "id": built["id"],
                "headline": built["headline"],
                "roads": built["roads"],
            }]
        }

        # Current helper behavior: headline uses event_type text.
        assert payload["events"][0]["id"] == patch_event["id"]
        assert payload["events"][0]["headline"] == "Incident"
        assert payload["events"][0]["roads"] == patch_event["roads"]

    def test_build_road_uses_first_matching_alias(self):
        sa, _ = ServiceArea.objects.get_or_create(
            id=9001,
            defaults={"name": "Sample District", "sortingOrder": 3, "parent": None},
        )

        event = Event.objects.create(
            id="alias-priority-event",
            approved=False,
            latest=True,
            latest_approved=True,
            user=self.user,
            event_type="Incident",
            status="Active",
            severity="Major",
            category="Collision",
            direction="Both directions",
            start={
                "name": "Unknown Road",
                "other": "Some marker",
                "coords": [-123.03, 49.27],
                "ROAD_NAME_ALIAS1": "Unknown Road",
                "ROAD_NAME_ALIAS2": "Hwy 1A",
                "ROAD_NAME_ALIAS3": "Riverview Bridge",
                "ROAD_NAME_ALIAS4": None,
                "ROAD_NAME_FULL": "Some marker",
            },
            impacts=[],
            geometry=GeometryCollection(Point(-123.03, 49.27)),
            service_area=sa,
            meta={"source": {"headline": "Incident", "description": "x"}},
        )

        payload = build_event_payload(event)
        assert payload["roads"][0]["name"] == "Highway 1A"

    def test_build_road_defaults_to_other_roads(self):
        sa, _ = ServiceArea.objects.get_or_create(
            id=9002,
            defaults={"name": "Sample District 2", "sortingOrder": 4, "parent": None},
        )

        event = Event.objects.create(
            id="alias-fallback-event",
            approved=False,
            latest=True,
            latest_approved=True,
            user=self.user,
            event_type="Incident",
            status="Active",
            severity="Major",
            category="Collision",
            direction="Both directions",
            start={
                "name": "Unknown Road",
                "other": "Some marker",
                "coords": [-123.03, 49.27],
                "ROAD_NAME_ALIAS1": "Unknown Road",
                "ROAD_NAME_ALIAS2": "Another Unknown Road",
                "ROAD_NAME_ALIAS3": "Third Unknown Road",
                "ROAD_NAME_ALIAS4": None,
                "ROAD_NAME_FULL": "Some marker",
            },
            impacts=[],
            geometry=GeometryCollection(Point(-123.03, 49.27)),
            service_area=sa,
            meta={"source": {"headline": "Incident", "description": "x"}},
        )

        payload = build_event_payload(event)
        assert payload["roads"][0]["name"] == "Other Roads"
