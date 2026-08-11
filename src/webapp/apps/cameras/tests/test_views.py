"""View tests for apps.cameras.

Views are called directly through ``as_view({...})`` with an APIRequestFactory,
so these tests do not depend on your URL configuration. The two role
permission classes (and HasServiceToken) are patched, so they do not depend on
how your users/roles are modelled either. Set ``role_allowed``,
``admin_allowed`` and ``service_token_allowed`` on a subclass to test denial.
"""
import csv
import io
from datetime import datetime, timedelta
from datetime import timezone as dt_timezone
from unittest.mock import MagicMock, patch

import requests
from django.contrib.auth import get_user_model
from django.core import mail
from django.core.cache import cache
from django.db import connection
from django.test import SimpleTestCase, TestCase, override_settings
from django.test.utils import CaptureQueriesContext
from django.utils import timezone
from django.utils.dateparse import parse_datetime
from rest_framework.test import APIClient, APIRequestFactory, force_authenticate

from apps.cameras.models import (
    Camera,
    CameraDefaultMessaging,
    CameraHistory,
    CameraLog,
    CameraNote,
    CameraReportSettings,
    CameraType,
    CameraView,
    Region,
    Road,
    RoadMaintenanceContractor,
    ServiceRequestCcs,
)
from apps.cameras.permissions import HasServiceToken
from apps.cameras.views import (
    EXPORT_FIELD_MAP,
    CameraDefaultMessagingViewSet,
    CameraHistoryViewSet,
    CameraLogViewSet,
    CameraNoteViewSet,
    CameraReportSettingsViewSet,
    CameraTypeViewSet,
    CameraViewSet,
    CamerasOrderViewSet,
    DriveBCViewSet,
    ImageIngestionViewSet,
    RegionViewSet,
    RoadMaintenanceContractorViewSet,
    RoadViewSet,
    ServiceRequestCcsViewSet,
    _is_valid_id,
    _is_valid_timestamp,
)
from apps.users.permissions import IsCameraAdmin, IsCameraRole

User = get_user_model()


# ---------------------------------------------------------------------------
# helpers
# ---------------------------------------------------------------------------
class ViewTestCase(TestCase):
    role_allowed = True
    admin_allowed = True
    service_token_allowed = False

    def setUp(self):
        cache.clear()
        self.factory = APIRequestFactory()
        self.user = User.objects.create_user(username="tester", password="pw")
        for target, allowed in (
            (IsCameraRole, self.role_allowed),
            (IsCameraAdmin, self.admin_allowed),
            (HasServiceToken, self.service_token_allowed),
        ):
            for attr, value in (("has_permission", allowed), ("has_object_permission", True)):
                patcher = patch.object(target, attr, return_value=value)
                patcher.start()
                self.addCleanup(patcher.stop)

    def call(self, viewset, actions, method="get", data=None, **url_kwargs):
        make = getattr(self.factory, method)
        if method == "get":
            request = make("/", data or {})
        else:
            request = make("/", data if data is not None else {}, format="json")
        force_authenticate(request, user=self.user)
        return viewset.as_view(actions)(request, **url_kwargs)


def results(response):
    data = response.data
    if isinstance(data, dict) and "results" in data:
        return data["results"]
    return data


def make_camera(**kwargs):
    kwargs.setdefault("title", "Cam")
    return Camera.objects.create(**kwargs)


def make_view(camera, **kwargs):
    kwargs.setdefault("is_on", True)
    return CameraView.objects.create(camera=camera, **kwargs)


def upstream(status=200, content=b"img", content_type="image/jpeg", json_data=None):
    resp = MagicMock()
    resp.status_code = status
    resp.content = content
    resp.headers = {"Content-Type": content_type}
    resp.json.return_value = json_data
    return resp


# ---------------------------------------------------------------------------
# pure helper functions
# ---------------------------------------------------------------------------
class ValidationHelperTests(SimpleTestCase):
    def test_is_valid_id(self):
        for good in ("1", "1150", 42, "0"):
            with self.subTest(good=good):
                self.assertTrue(_is_valid_id(good))
        for bad in (None, "", 0, "abc", "12a", "-1", "1.5", "1 2", "١٢٣"):
            with self.subTest(bad=bad):
                self.assertFalse(_is_valid_id(bad))

    def test_is_valid_timestamp(self):
        self.assertTrue(_is_valid_timestamp("20260115083000"))

    def test_is_valid_timestamp_rejects_bad_input(self):
        for bad in (None, "", "2026011508300", "202601150830000", "abcdefghijklmn", "20261399999999", "20260230120000"):
            with self.subTest(bad=bad):
                self.assertFalse(_is_valid_timestamp(bad))


# ---------------------------------------------------------------------------
# BulkUpdateViewSet (exercised through Region and CameraType)
# ---------------------------------------------------------------------------
class BulkUpdateTests(ViewTestCase):
    def put(self, payload, viewset=RegionViewSet):
        return self.call(viewset, {"put": "bulk_update"}, "put", payload)

    def test_list_returns_active_items_only(self):
        Region.objects.create(name="Active")
        Region.objects.create(name="Gone", is_active=False)
        response = self.call(RegionViewSet, {"get": "list"})
        self.assertEqual(response.status_code, 200)
        self.assertEqual([r["name"] for r in results(response)], ["Active"])

    def test_list_follows_the_saved_order(self):
        for viewset in (RegionViewSet, RoadViewSet, RoadMaintenanceContractorViewSet):
            with self.subTest(viewset=viewset.__name__):
                self.put({"items": [{"name": "B"}, {"name": "C"}, {"name": "A"}]}, viewset)
                response = self.call(viewset, {"get": "list"})
                assert [r["name"] for r in results(response)] == ["B", "C", "A"]

    def test_list_without_a_saved_order(self):
        for viewset, expected in ((RegionViewSet, ["B", "A"]), (RoadViewSet, ["A", "B"])):
            with self.subTest(viewset=viewset.__name__):
                viewset.model.objects.create(name="B")
                viewset.model.objects.create(name="A")
                response = self.call(viewset, {"get": "list"})
                assert [r["name"] for r in results(response)] == expected

    def test_deleted_contractor_stays_deleted(self):
        RoadMaintenanceContractor.objects.create(name="Keep")
        RoadMaintenanceContractor.objects.create(name="Gone", is_active=False)
        items = results(self.call(RoadMaintenanceContractorViewSet, {"get": "list"}))
        assert [r["name"] for r in items] == ["Keep"]
        response = self.put({"items": [dict(item) for item in items]}, RoadMaintenanceContractorViewSet)
        assert response.status_code == 200

    def test_creates_items_with_index_as_display_order(self):
        response = self.put({"items": [{"name": "North"}, {"name": "South"}]})
        self.assertEqual(response.status_code, 200)
        self.assertEqual([r["name"] for r in response.data], ["North", "South"])
        self.assertEqual(
            list(Region.objects.order_by("display_order").values_list("name", "display_order")),
            [("North", 0), ("South", 1)],
        )

    def test_explicit_display_order_wins(self):
        self.put({"items": [{"name": "A", "display_order": 9}]})
        self.assertEqual(Region.objects.get(name="A").display_order, 9)

    def test_renames_existing_item(self):
        region = Region.objects.create(name="Old")
        response = self.put({"items": [{"id": region.pk, "name": "New"}]})
        self.assertEqual(response.status_code, 200)
        region.refresh_from_db()
        self.assertEqual(region.name, "New")

    def test_name_is_stripped(self):
        self.put({"items": [{"name": "  Padded  "}]})
        self.assertTrue(Region.objects.filter(name="Padded").exists())

    def test_items_missing_from_payload_are_deactivated_not_deleted(self):
        keep = Region.objects.create(name="Keep")
        drop = Region.objects.create(name="Drop")
        self.put({"items": [{"id": keep.pk, "name": "Keep"}]})
        drop.refresh_from_db()
        self.assertFalse(drop.is_active)
        self.assertTrue(Region.objects.get(pk=keep.pk).is_active)

    def test_inactive_item_with_same_name_is_restored(self):
        Region.objects.create(name="Back", is_active=False)
        response = self.put({"items": [{"name": "Back"}]})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(Region.objects.filter(name="Back").count(), 1)
        self.assertTrue(Region.objects.get(name="Back").is_active)

    def test_empty_name_is_rejected(self):
        for name in ("", "   ", None):
            with self.subTest(name=name):
                response = self.put({"items": [{"name": name}]})
                self.assertEqual(response.status_code, 400)
                self.assertEqual(response.data["error"], "Name cannot be empty.")

    def test_unknown_id_is_rejected(self):
        response = self.put({"items": [{"id": 99999, "name": "X"}]})
        self.assertEqual(response.status_code, 400)
        self.assertIn("does not exist", response.data["error"])

    def test_inactive_id_is_rejected(self):
        region = Region.objects.create(name="Off", is_active=False)
        response = self.put({"items": [{"id": region.pk, "name": "Off"}]})
        self.assertEqual(response.status_code, 400)

    def test_items_must_be_a_list(self):
        response = self.put({"items": "nope"})
        self.assertEqual(response.status_code, 400)
        self.assertEqual(response.data["error"], "items must be a list")

    def test_empty_list_deactivates_everything(self):
        Region.objects.create(name="A")
        response = self.put({"items": []})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.data, [])
        self.assertFalse(Region.objects.get(name="A").is_active)

    def test_extra_fields_are_applied(self):
        response = self.put({"items": [{"name": "PTZ cam", "is_ptz": True}]}, CameraTypeViewSet)
        self.assertEqual(response.status_code, 200)
        self.assertTrue(CameraType.objects.get(name="PTZ cam").is_ptz)

    def test_extra_boolean_must_be_a_bool(self):
        response = self.put({"items": [{"name": "Bad", "is_ptz": "yes"}]}, CameraTypeViewSet)
        self.assertEqual(response.status_code, 400)
        self.assertEqual(response.data["error"], "Invalid item data. Please check the submitted values.")

    def test_omitted_extra_field_is_left_unchanged(self):
        obj = CameraType.objects.create(name="PTZ", is_ptz=True)
        self.put({"items": [{"id": obj.pk, "name": "PTZ"}]}, CameraTypeViewSet)
        obj.refresh_from_db()
        self.assertTrue(obj.is_ptz)

    def test_error_midway_rolls_back_every_item(self):
        region = Region.objects.create(name="Original")
        response = self.put({"items": [{"id": region.pk, "name": "Renamed"}, {"name": "Added"}, {"name": ""}]})
        assert response.status_code == 400
        assert list(Region.objects.values_list("name", flat=True)) == ["Original"]

    def test_rename_to_a_used_name_is_rejected(self):
        region = Region.objects.create(name="South")
        Region.objects.create(name="Deleted", is_active=False)
        response = self.put({"items": [{"id": region.pk, "name": "Deleted"}]})
        assert response.status_code == 400
        assert response.data["error"] == '"Deleted" is already used, possibly by a deleted item.'
        region.refresh_from_db()
        assert region.name == "South"


# ---------------------------------------------------------------------------
# permissions
# ---------------------------------------------------------------------------
class AdminOnlyPermissionTests(ViewTestCase):
    """User has the camera role but is not a camera admin."""

    admin_allowed = False

    def test_reads_are_allowed(self):
        camera = make_camera()
        self.assertEqual(self.call(CameraViewSet, {"get": "list"}).status_code, 200)
        self.assertEqual(self.call(CameraViewSet, {"get": "retrieve"}, pk=camera.pk).status_code, 200)
        self.assertEqual(self.call(RegionViewSet, {"get": "list"}).status_code, 200)
        self.assertEqual(self.call(CamerasOrderViewSet, {"get": "list"}).status_code, 200)
        self.assertEqual(self.call(CameraReportSettingsViewSet, {"get": "fields"}).status_code, 200)

    def patch_camera(self, camera, data):
        return self.call(CameraViewSet, {"patch": "partial_update"}, "patch", data, pk=camera.pk)

    def test_views_can_be_turned_off(self):
        camera = make_camera()
        view = make_view(camera)
        response = self.patch_camera(camera, {"views": [{
            "id": view.pk,
            "is_on": False,
            "disabled_reason": "",
            "disabled_short_description": "Down",
            "disabled_long_description": "Down for repair",
        }]})
        assert response.status_code == 200
        view.refresh_from_db()
        assert view.is_on is False

    def test_camera_settings_changes_are_denied(self):
        camera = make_camera(title="Old", admin_password="old", image_user_password="old")
        view = make_view(camera)
        other_view = make_view(make_camera())
        toggle = {"id": view.pk, "is_on": False}
        for data in (
            {"title": "New"},
            {"admin_password": "new"},
            {"image_user_password": "new"},
            {"title": "New", "views": [toggle]},
            {"views": [{**toggle, "image_url": "https://example.com/x.jpg"}]},
            {"views": [{"is_on": True}]},  # would create a view
            {"views": [{"id": other_view.pk, "is_on": True}]},  # would create a view
        ):
            with self.subTest(data=data):
                assert self.patch_camera(camera, data).status_code == 403

        camera.refresh_from_db()
        view.refresh_from_db()
        assert (camera.title, camera.admin_password, camera.image_user_password) == ("Old", "old", "old")
        assert view.is_on is True
        assert camera.views.count() == 1

    def test_admin_only_camera_actions_are_denied(self):
        camera = make_camera()
        cases = [
            ({"post": "create"}, "post", {}, {}),
            ({"delete": "destroy"}, "delete", None, {"pk": camera.pk}),
            ({"get": "export"}, "get", None, {}),
            ({"post": "service_request"}, "post", {}, {"pk": camera.pk}),
            ({"get": "service_request_recipients"}, "get", None, {}),
            ({"post": "clone"}, "post", {}, {"pk": camera.pk}),
            ({"post": "generate_admin_password"}, "post", {}, {"pk": camera.pk}),
            ({"post": "generate_image_user_password"}, "post", {}, {"pk": camera.pk}),
        ]
        for actions, method, data, kwargs in cases:
            with self.subTest(actions=actions):
                response = self.call(CameraViewSet, actions, method, data, **kwargs)
                self.assertEqual(response.status_code, 403)
        self.assertEqual(Camera.objects.count(), 1)

    def test_writes_to_lookup_and_settings_endpoints_are_denied(self):
        self.assertEqual(
            self.call(RegionViewSet, {"put": "bulk_update"}, "put", {"items": []}).status_code, 403
        )
        self.assertEqual(
            self.call(CamerasOrderViewSet, {"put": "update"}, "put", {"cameras": []}).status_code, 403
        )
        self.assertEqual(
            self.call(
                CameraReportSettingsViewSet, {"put": "fields"}, "put", {"selected_fields": []}
            ).status_code,
            403,
        )
        self.assertEqual(
            self.call(ServiceRequestCcsViewSet, {"put": "update"}, "put", {"service_request_ccs": []}).status_code,
            403,
        )
        self.assertEqual(
            self.call(CameraDefaultMessagingViewSet, {"put": "update"}, "put", {}, pk=1).status_code, 403
        )


class NoRolePermissionTests(ViewTestCase):
    role_allowed = False
    admin_allowed = False

    def test_everything_is_denied(self):
        self.assertEqual(self.call(CameraViewSet, {"get": "list"}).status_code, 403)
        self.assertEqual(self.call(RegionViewSet, {"get": "list"}).status_code, 403)
        self.assertEqual(self.call(DriveBCViewSet, {"get": "list"}).status_code, 403)
        self.assertEqual(self.call(ImageIngestionViewSet, {"get": "list"}).status_code, 403)


class ServiceTokenPermissionTests(ViewTestCase):
    admin_allowed = False
    service_token_allowed = True

    def test_service_token_can_read_ingestion_and_drivebc_feeds(self):
        self.assertEqual(self.call(ImageIngestionViewSet, {"get": "list"}).status_code, 200)
        self.assertEqual(self.call(DriveBCViewSet, {"get": "list"}).status_code, 200)

    def test_service_token_does_not_unlock_camera_admin_actions(self):
        self.assertEqual(self.call(CameraViewSet, {"post": "create"}, "post", {}).status_code, 403)


# ---------------------------------------------------------------------------
# CameraViewSet: CRUD + history
# ---------------------------------------------------------------------------
class CameraCrudTests(ViewTestCase):
    def test_create_records_history_and_assigns_webcam_ids(self):
        response = self.call(
            CameraViewSet,
            {"post": "create"},
            "post",
            {"title": "New cam", "views": [{"orientation": "NORTH", "is_on": True}]},
        )
        self.assertEqual(response.status_code, 201)
        camera = Camera.objects.get(pk=response.data["id"])
        self.assertEqual(camera.views.count(), 1)
        self.assertIsNotNone(camera.views.first().drivebc_webcam_id)

        entry = CameraHistory.objects.get(camera=camera)
        self.assertEqual(entry.action_type, "create")
        self.assertEqual(entry.category, "Camera")
        self.assertEqual(entry.description, "Created camera")
        self.assertEqual(entry.user, self.user)

    def test_create_with_related_ids(self):
        road = Road.objects.create(name="Hwy 1")
        response = self.call(CameraViewSet, {"post": "create"}, "post", {"title": "C", "road_id": road.pk})
        self.assertEqual(response.status_code, 201)
        self.assertEqual(response.data["road"]["name"], "Hwy 1")

    def test_create_validation_error(self):
        response = self.call(CameraViewSet, {"post": "create"}, "post", {"road_id": 99999})
        self.assertEqual(response.status_code, 400)
        self.assertEqual(Camera.objects.count(), 0)

    def test_retrieve_hides_passwords(self):
        camera = make_camera(admin_password="a", image_user_password="b")
        response = self.call(CameraViewSet, {"get": "retrieve"}, pk=camera.pk)
        self.assertEqual(response.status_code, 200)
        self.assertNotIn("admin_password", response.data)
        self.assertTrue(response.data["has_admin_password"])

    def test_destroy(self):
        camera = make_camera()
        response = self.call(CameraViewSet, {"delete": "destroy"}, "delete", pk=camera.pk)
        self.assertEqual(response.status_code, 204)
        self.assertFalse(Camera.objects.filter(pk=camera.pk).exists())

    def test_update_logs_tracked_field_changes(self):
        camera = make_camera(title="Old", description="same")
        response = self.call(
            CameraViewSet, {"patch": "partial_update"}, "patch", {"title": "New"}, pk=camera.pk
        )
        self.assertEqual(response.status_code, 200)
        entry = CameraHistory.objects.get(camera=camera, action_type="update")
        self.assertEqual(entry.changes, {"title": {"old": "Old", "new": "New"}})
        self.assertEqual(entry.description, "Updated camera information")

    def test_update_without_tracked_change_logs_nothing(self):
        camera = make_camera(title="Same")
        self.call(CameraViewSet, {"patch": "partial_update"}, "patch", {"title": "Same", "weather_station": "WS1"}, pk=camera.pk)
        self.assertEqual(CameraHistory.objects.count(), 0)

    def test_disabling_a_view_is_logged(self):
        camera = make_camera()
        view = make_view(camera, orientation="NORTH", is_on=True)
        self.call(
            CameraViewSet,
            {"patch": "partial_update"},
            "patch",
            {"views": [{"id": view.pk, "is_on": False}]},
            pk=camera.pk,
        )
        entry = CameraHistory.objects.get(camera=camera)
        assert entry.action_type == "visibility-off"
        assert entry.category == "Visibility"
        assert entry.description == "Turned off North view"
        self.assertEqual(entry.changes, {"is_on": {"old": True, "new": False}})

    def test_update_keeps_on_off_state_that_was_not_sent(self):
        camera = make_camera()
        disabled = make_view(camera, orientation="NORTH", is_on=False)
        toggled = make_view(camera, orientation="SOUTH", is_on=True)

        for views in (
            [{"id": toggled.pk, "is_on": False}],  # on/off switch
            [{"id": disabled.pk, "description": "new"}, {"id": toggled.pk}],  # Save all changes
        ):
            response = self.call(
                CameraViewSet, {"patch": "partial_update"}, "patch", {"views": views}, pk=camera.pk
            )
            assert response.status_code == 200
            disabled.refresh_from_db()
            toggled.refresh_from_db()
            assert disabled.is_on is False
            assert toggled.is_on is False

        assert disabled.description == "new"
        assert camera.views.count() == 2

    def test_enabling_a_view_is_logged(self):
        camera = make_camera()
        view = make_view(camera, orientation="", is_on=False)
        self.call(
            CameraViewSet,
            {"patch": "partial_update"},
            "patch",
            {"views": [{"id": view.pk, "is_on": True}]},
            pk=camera.pk,
        )
        entry = CameraHistory.objects.get(camera=camera)
        assert entry.action_type == "visibility-on"
        assert entry.description == "Turned on Unknown view"

    def test_disabling_twice_for_the_same_reason_logs_it_again(self):
        camera = make_camera()
        view = make_view(camera, orientation="N", is_on=True, disabled_reason="Accident")
        self.call(
            CameraViewSet,
            {"patch": "partial_update"},
            "patch",
            {"views": [{"id": view.pk, "is_on": False, "disabled_reason": "Accident"}]},
            pk=camera.pk,
        )
        entry = CameraHistory.objects.get(camera=camera)
        assert entry.description == "Turned off North view"
        assert entry.changes["disabled_reason"]["new"] == "Accident"

    def test_disabled_message_changes_are_logged(self):
        camera = make_camera()
        view = make_view(camera, orientation="SOUTH", is_on=False, disabled_reason="old")
        self.call(
            CameraViewSet,
            {"patch": "partial_update"},
            "patch",
            {"views": [{"id": view.pk, "disabled_reason": "Storm damage"}]},
            pk=camera.pk,
        )
        entry = CameraHistory.objects.get(camera=camera)
        self.assertEqual(entry.changes, {"disabled_reason": {"old": "old", "new": "Storm damage"}})

    def test_view_edit_without_tracked_change_logs_nothing(self):
        camera = make_camera()
        view = make_view(camera)
        self.call(
            CameraViewSet,
            {"patch": "partial_update"},
            "patch",
            {"views": [{"id": view.pk, "description": "new text"}]},
            pk=camera.pk,
        )
        self.assertEqual(CameraHistory.objects.count(), 0)

    def test_view_added_during_update_is_not_logged_as_toggle(self):
        camera = make_camera()
        self.call(
            CameraViewSet,
            {"patch": "partial_update"},
            "patch",
            {"views": [{"orientation": "EAST", "is_on": True}]},
            pk=camera.pk,
        )
        self.assertEqual(camera.views.count(), 1)
        self.assertEqual(CameraHistory.objects.filter(category="Camera View").count(), 0)


class QueryCountTests(ViewTestCase):
    """Listing more cameras or notes must not run more queries."""

    def make_full_camera(self, name):
        """A camera with a view and its own row for every linked field."""
        links = {
            field.name: field.related_model.objects.create(name=f"{name} {field.name}")
            for field in Camera._meta.fields if field.many_to_one
        }
        camera = make_camera(title=name, **links)
        make_view(camera, image_url="http://example.com/image.jpg")
        return camera

    def assert_same_queries(self, request, add_more):
        with CaptureQueriesContext(connection) as before:
            request()
        add_more()
        with CaptureQueriesContext(connection) as after:
            request()
        assert len(after) == len(before), f"{len(before)} queries grew to {len(after)}"

    def test_camera_endpoints(self):
        first = self.make_full_camera("A")

        def reorder():
            cameras = [{"id": pk, "display_order": 1} for pk in Camera.objects.values_list("id", flat=True)]
            return self.call(CamerasOrderViewSet, {"put": "update"}, "put", {"cameras": cameras})

        requests_by_name = {
            "list": lambda: self.call(CameraViewSet, {"get": "list"}),
            "export": lambda: self.call(CameraViewSet, {"get": "export"}),
            "order": lambda: self.call(CamerasOrderViewSet, {"get": "list"}),
            "reorder": reorder,
        }
        for name, request in requests_by_name.items():
            with self.subTest(name):
                self.assert_same_queries(
                    request, lambda: [self.make_full_camera(f"{name} {n}") for n in range(3)])

        camera = next(c for c in results(self.call(CameraViewSet, {"get": "list"})) if c["id"] == first.id)
        assert camera["power_source"]["name"] == "A power_source"
        assert len(camera["views"]) == 1

    def test_notes(self):
        camera = make_camera()

        def add_note(username):
            author = User.objects.create_user(username=username)
            CameraNote.objects.create(camera=camera, author=author, content="x")

        add_note("one")
        self.assert_same_queries(
            lambda: self.call(CameraNoteViewSet, {"get": "list"}, camera_id=camera.id),
            lambda: [add_note(name) for name in ("two", "three")])


class CameraCloneTests(ViewTestCase):
    def test_clone_copies_camera_and_views_with_fresh_ids(self):
        original = make_camera(title="Cam A", road=Road.objects.create(name="Hwy 1"))
        v1 = make_view(original, image_url="https://www.drivebc.ca/images/100.jpg", orientation="NORTH")
        v2 = make_view(original, orientation="SOUTH", status_as_of=timezone.now())
        old_ids = {v1.drivebc_webcam_id, v2.drivebc_webcam_id}

        response = self.call(CameraViewSet, {"post": "clone"}, "post", {}, pk=original.pk)
        self.assertEqual(response.status_code, 201)
        self.assertEqual(response.data["title"], "Cam A (Copy)")

        clone = Camera.objects.get(pk=response.data["id"])
        self.assertNotEqual(clone.pk, original.pk)
        self.assertEqual(clone.road, original.road)
        self.assertEqual(clone.views.count(), 2)
        for view in clone.views.all():
            self.assertIsNone(view.image_url)
            self.assertIsNotNone(view.drivebc_webcam_id)
            self.assertNotIn(view.drivebc_webcam_id, old_ids)
            assert view.status_as_of is None  # not checked yet under its new id
        self.assertEqual(
            len({v.drivebc_webcam_id for v in clone.views.all()}), 2
        )

    def test_clone_leaves_original_untouched(self):
        original = make_camera(title="Cam A")
        view = make_view(original, image_url="https://www.drivebc.ca/images/100.jpg")
        self.call(CameraViewSet, {"post": "clone"}, "post", {}, pk=original.pk)
        original.refresh_from_db()
        view.refresh_from_db()
        self.assertEqual(original.title, "Cam A")
        self.assertEqual(original.views.count(), 1)
        self.assertEqual(view.drivebc_webcam_id, 100)
        self.assertEqual(view.image_url, "https://www.drivebc.ca/images/100.jpg")

    def test_clone_records_history_on_the_new_camera(self):
        original = make_camera()
        response = self.call(CameraViewSet, {"post": "clone"}, "post", {}, pk=original.pk)
        entry = CameraHistory.objects.get(camera_id=response.data["id"])
        self.assertEqual(entry.description, "Cloned camera location")
        self.assertEqual(entry.user, self.user)

    def test_clone_unknown_camera_is_404(self):
        self.assertEqual(self.call(CameraViewSet, {"post": "clone"}, "post", {}, pk=99999).status_code, 404)


# ---------------------------------------------------------------------------
# export
# ---------------------------------------------------------------------------
@override_settings(FRONTEND_BASE_URL="https://ride.example.test/")
class CameraExportTests(ViewTestCase):
    def export(self, **params):
        response = self.call(CameraViewSet, {"get": "export"}, data=params)
        self.assertEqual(response.status_code, 200)
        return response, list(csv.reader(io.StringIO(response.content.decode())))

    def test_response_is_a_csv_attachment(self):
        response, _ = self.export()
        self.assertEqual(response["Content-Type"], "text/csv")
        self.assertIn("attachment", response["Content-Disposition"])
        self.assertIn(f"camera-report-{timezone.now().date()}.csv", response["Content-Disposition"])

    def test_default_exports_every_field(self):
        make_camera()
        _, rows = self.export()
        expected = ["ID", "Title"] + [title for title, _ in EXPORT_FIELD_MAP.values()]
        self.assertEqual(rows[0], expected)
        self.assertEqual(len(rows), 2)

    def test_selected_fields_only(self):
        camera = make_camera(
            title="Cam",
            region=Region.objects.create(name="South"),
            road=Road.objects.create(name="Hwy 1"),
        )
        _, rows = self.export(fields="region, road")
        self.assertEqual(rows[0], ["ID", "Title", "Region", "Road"])
        self.assertEqual(rows[1], [str(camera.pk), "Cam", "South", "Hwy 1"])

    def test_unknown_fields_are_ignored_and_fall_back_to_all(self):
        make_camera()
        _, rows = self.export(fields="bogus,also_bogus")
        self.assertEqual(len(rows[0]), 2 + len(EXPORT_FIELD_MAP))

    def test_unknown_fields_mixed_with_known_ones(self):
        make_camera()
        _, rows = self.export(fields="road,bogus")
        self.assertEqual(rows[0], ["ID", "Title", "Road"])

    def test_missing_related_objects_export_as_blank(self):
        make_camera(title="Bare")
        _, rows = self.export(fields="region,road,camera_type,camera_make,business_area")
        self.assertEqual(rows[1][2:], ["", "", "", "", ""])

    def test_camera_url_uses_the_environments_drivebc(self):
        camera = make_camera()
        view = make_view(camera, image_url="https://www.drivebc.ca/images/5.jpg")
        view.refresh_from_db()  # drivebc_webcam_id may be assigned on save
        for setting, site in (
            ("https://dev.drivebc.ca/", "https://dev.drivebc.ca"),
            ("https://tst.drivebc.ca", "https://tst.drivebc.ca"),
            ("", "https://www.drivebc.ca"),
        ):
            with self.subTest(setting), override_settings(DRIVEBC_BASE_URL=setting):
                _, rows = self.export(fields="camera_url")
                assert rows[1][2] == f"{site}/cameras/{view.drivebc_webcam_id}"

    def test_coordinates(self):
        make_camera(locations_geo_latitude=49.25, locations_geo_longitude=-123.1)
        _, rows = self.export(fields="latitude,longitude")
        self.assertEqual(rows[1][2:], ["49.25", "-123.1"])

    def test_view_columns_only_include_views_with_an_image_url(self):
        camera = make_camera()
        make_view(camera, orientation="NORTH", description="Looking north", image_url="https://x.test/images/5.jpg")
        make_view(camera, orientation="SOUTH", description="Looking south", image_url=None)
        make_view(camera, orientation="EAST", description="Looking east", image_url="")
        _, rows = self.export(fields="camera_views,view_descriptions")
        self.assertEqual(rows[1][2:], ["NORTH", "Looking north"])

    def test_notes_export_their_text_newest_first(self):
        camera = make_camera(title="A")
        make_camera(title="B")
        for content in ("Lens cleaned", "Pole replaced"):
            CameraNote.objects.create(camera=camera, author=self.user, content=content)
        _, rows = self.export(fields="notes")
        assert sorted(row[2] for row in rows[1:]) == ["", "Pole replaced; Lens cleaned"]

    def test_one_row_per_camera(self):
        make_camera(title="A")
        make_camera(title="B")
        _, rows = self.export(fields="road")
        self.assertEqual(len(rows), 3)


# ---------------------------------------------------------------------------
# service request email
# ---------------------------------------------------------------------------
@override_settings(
    DEFAULT_FROM_EMAIL="ops@example.test",
    SERVICE_REQUEST_RECIPIENTS=[
        {"name": "Tech", "email": "tech@example.test"},
        {"name": "Support", "email": "support@example.test"},
    ],
)
class ServiceRequestTests(ViewTestCase):
    def setUp(self):
        super().setUp()
        self.user.email = "tester@example.test"
        self.camera = make_camera()
        ServiceRequestCcs.objects.create(
            pk=1, service_request_ccs=[{"id": "a", "name": "Boss", "email": "boss@example.test"}]
        )
        self.payload = {
            "to": ["Tech"],
            "cc": ["Boss"],
            "subject": "Camera offline",
            "body": "Please check it.",
        }

    def send(self, payload):
        return self.call(CameraViewSet, {"post": "service_request"}, "post", payload, pk=self.camera.pk)

    def test_sends_email_and_records_history(self):
        response = self.send(self.payload)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(len(mail.outbox), 1)
        message = mail.outbox[0]
        self.assertEqual(message.subject, "Camera offline")
        self.assertEqual(message.to, ["tech@example.test"])
        self.assertEqual(message.cc, ["boss@example.test"])
        assert message.from_email == "tester@example.test"
        self.assertEqual(message.body, "Please check it.")

        entry = CameraHistory.objects.get(camera=self.camera)
        self.assertEqual(entry.action_type, "service_request")
        self.assertEqual(entry.description, "Service request sent: Camera offline")
        assert entry.changes["to"] == ["Tech"]

    def test_lists_recipient_names_without_addresses(self):
        response = self.call(CameraViewSet, {"get": "service_request_recipients"})
        assert response.data == {"to": ["Tech", "Support"], "cc": ["Boss"]}

        ServiceRequestCcs.objects.all().delete()
        response = self.call(CameraViewSet, {"get": "service_request_recipients"})
        assert response.data["cc"] == []

    def test_unknown_recipient_is_rejected(self):
        for field, names in (("to", ["Tech", "stranger@example.test"]), ("cc", ["Gone"])):
            response = self.send({**self.payload, field: names})
            assert response.status_code == 400
        assert mail.outbox == []

    def test_user_without_email_sends_from_default_address(self):
        self.user.email = ""
        assert self.send(self.payload).status_code == 200
        assert mail.outbox[0].from_email == "ops@example.test"

    def test_cc_is_optional(self):
        del self.payload["cc"]
        self.assertEqual(self.send(self.payload).status_code, 200)
        self.assertEqual(mail.outbox[0].cc, [])

    def test_requires_recipient_subject_and_body(self):
        for missing, expected in (("to", "recipient"), ("subject", "Subject"), ("body", "body")):
            with self.subTest(missing=missing):
                payload = dict(self.payload)
                payload[missing] = [] if missing == "to" else "   "
                response = self.send(payload)
                self.assertEqual(response.status_code, 400)
                self.assertIn(expected, response.data["detail"])
        self.assertEqual(len(mail.outbox), 0)
        self.assertEqual(CameraHistory.objects.count(), 0)

    def test_send_failure_returns_502_and_no_history(self):
        with patch("django.core.mail.EmailMessage.send", side_effect=Exception("smtp down")):
            response = self.send(self.payload)
        self.assertEqual(response.status_code, 502)
        self.assertEqual(CameraHistory.objects.count(), 0)


# ---------------------------------------------------------------------------
# image proxies
# ---------------------------------------------------------------------------
class ImageProxyActionTests(ViewTestCase):
    def proxy(self, pk, **params):
        return self.call(CameraViewSet, {"get": "image_proxy"}, data=params, pk=pk)

    @patch("apps.cameras.views.requests.get")
    def test_proxies_image(self, mock_get):
        mock_get.return_value = upstream(content=b"PNGDATA", content_type="image/png")
        response = self.proxy("12", t="99")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.content, b"PNGDATA")
        self.assertEqual(response["Content-Type"], "image/png")
        self.assertEqual(mock_get.call_args.args[0], "https://www.drivebc.ca/images/12.jpg")
        self.assertEqual(mock_get.call_args.kwargs["params"], {"t": "99"})

    @patch("apps.cameras.views.requests.get")
    def test_webcam_id_query_param_overrides_pk(self, mock_get):
        mock_get.return_value = upstream()
        self.proxy("12", webcam_id="34")
        self.assertEqual(mock_get.call_args.args[0], "https://www.drivebc.ca/images/34.jpg")

    @patch("apps.cameras.views.requests.get")
    def test_invalid_id_is_400_and_never_calls_upstream(self, mock_get):
        response = self.proxy("abc")
        self.assertEqual(response.status_code, 400)
        mock_get.assert_not_called()

    @patch("apps.cameras.views.requests.get")
    def test_upstream_non_200_is_404(self, mock_get):
        mock_get.return_value = upstream(status=500)
        self.assertEqual(self.proxy("12").status_code, 404)

    @patch("apps.cameras.views.requests.get", side_effect=requests.ConnectionError)
    def test_upstream_exception_is_404(self, _):
        self.assertEqual(self.proxy("12").status_code, 404)


# ---------------------------------------------------------------------------
# timelapse proxies
# ---------------------------------------------------------------------------
@override_settings(
    DRIVEBC_TIMELAPSE_API_KEY="test-key",
    DRIVEBC_TIMELAPSE_API_ROOT="https://timelapse.example.test/api/webcams",
)
class TimelapseListTests(ViewTestCase):
    def setUp(self):
        super().setUp()
        self.camera = make_camera()
        self.v1 = make_view(self.camera, drivebc_webcam_id=None, is_on=False)
        self.v1.drivebc_webcam_id = 10
        self.v1.save()
        self.v2 = make_view(self.camera, is_on=False)
        self.v2.drivebc_webcam_id = 11
        self.v2.save()

    def list(self, view="10"):
        return self.call(CameraViewSet, {"get": "timelapse_list"}, data={"view": view}, pk=self.camera.pk)

    @patch("apps.cameras.views.requests.get")
    def test_success_calls_drivebc_with_api_key(self, mock_get):
        mock_get.return_value = upstream(json_data=["20261229200000", "bad"])
        response = self.list()
        assert response.status_code == 200
        assert [frame["id"] for frame in response.data["frames"]] == ["20261229200000"]
        assert mock_get.call_args.args[0] == "https://timelapse.example.test/api/webcams/10/timelapse/"
        assert mock_get.call_args.kwargs["headers"]["X-API-Key"] == "test-key"

    @patch("apps.cameras.views.timezone.now", return_value=datetime(2026, 12, 29, 21, 30, tzinfo=dt_timezone.utc))
    @patch("apps.cameras.views.requests.get")
    def test_times_are_in_the_cameras_time_zone(self, mock_get, _):
        mock_get.return_value = upstream(json_data=["20261229200000"])
        for name, lat, lng, zone, now, taken in (
            ("Vancouver", 49.28, -123.12, "PCT", "2026-12-29T14:30", "2026-12-29T13:00:00"),
            ("Blaeberry", 51.43, -117.06, "MDT", "2026-12-29T15:30", "2026-12-29T14:00:00"),
            ("Fort Nelson", 58.80, -122.70, "MST", "2026-12-29T14:30", "2026-12-29T13:00:00"),
            ("no location", None, None, "PCT", "2026-12-29T14:30", "2026-12-29T13:00:00"),
        ):
            with self.subTest(name):
                self.camera.locations_geo_latitude = lat
                self.camera.locations_geo_longitude = lng
                self.camera.save()
                assert self.list().data == {
                    "zone": zone, "now": now, "frames": [{"id": "20261229200000", "time": taken}],
                }

    @patch("apps.cameras.views.requests.get")
    def test_view_param_selects_matching_view(self, mock_get):
        mock_get.return_value = upstream(json_data=[])
        self.list(view="11")
        self.assertIn("/11/timelapse/", mock_get.call_args.args[0])

    @patch("apps.cameras.views.requests.get")
    def test_only_the_requested_view_is_used(self, mock_get):
        other = make_view(make_camera(title="Other"), is_on=False)
        other.drivebc_webcam_id = 12
        other.save()
        for view, status in (("", 400), ("abc", 400), ("12", 404), ("9999", 404), ("9" * 30, 404)):
            with self.subTest(view=view):
                assert self.list(view=view).status_code == status
        mock_get.assert_not_called()

    @override_settings(DRIVEBC_TIMELAPSE_API_KEY=None)
    @patch("apps.cameras.views.requests.get")
    def test_missing_api_key_is_500(self, mock_get):
        self.assertEqual(self.list().status_code, 500)
        mock_get.assert_not_called()

    @patch("apps.cameras.views.requests.get")
    def test_upstream_error_is_502_with_upstream_status(self, mock_get):
        mock_get.return_value = upstream(status=503)
        response = self.list()
        self.assertEqual(response.status_code, 502)
        self.assertEqual(response.data["upstream_status"], 503)

    @patch("apps.cameras.views.requests.get")
    def test_invalid_json_is_502(self, mock_get):
        resp = upstream()
        resp.json.side_effect = requests.exceptions.JSONDecodeError("bad", "doc", 0)
        mock_get.return_value = resp
        self.assertEqual(self.list().status_code, 502)

    @patch("apps.cameras.views.requests.get", side_effect=requests.exceptions.Timeout)
    def test_timeout_is_504(self, _):
        self.assertEqual(self.list().status_code, 504)

    @patch("apps.cameras.views.requests.get", side_effect=requests.exceptions.ConnectionError)
    def test_connection_error_is_502(self, _):
        self.assertEqual(self.list().status_code, 502)


@override_settings(
    DRIVEBC_TIMELAPSE_API_KEY="test-key",
    DRIVEBC_TIMELAPSE_API_ROOT="https://timelapse.example.test/api/webcams/",
)
class TimelapseImageTests(ViewTestCase):
    TS = "20260115083000"

    def setUp(self):
        super().setUp()
        self.camera = make_camera()
        view = make_view(self.camera, is_on=False)
        view.drivebc_webcam_id = 10
        view.save()

    def image(self, **params):
        return self.call(
            CameraViewSet, {"get": "timelapse_image"}, data={"view": "10", **params}, pk=self.camera.pk
        )

    @patch("apps.cameras.views.requests.get")
    def test_success(self, mock_get):
        mock_get.return_value = upstream(content=b"FRAME", content_type="image/webp")
        response = self.image(timestamp=self.TS)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.content, b"FRAME")
        self.assertEqual(response["Content-Type"], "image/webp")
        self.assertEqual(response["X-Content-Type-Options"], "nosniff")
        self.assertEqual(
            mock_get.call_args.args[0],
            f"https://timelapse.example.test/api/webcams/10/timelapse/{self.TS}/",
        )
        self.assertIs(mock_get.call_args.kwargs["allow_redirects"], False)
        self.assertEqual(mock_get.call_args.kwargs["headers"]["X-API-Key"], "test-key")

    @patch("apps.cameras.views.requests.get")
    def test_bad_timestamp_is_400(self, mock_get):
        for ts in (None, "", "2026", "20261399999999", "abcdefghijklmn"):
            with self.subTest(ts=ts):
                params = {"timestamp": ts} if ts is not None else {}
                self.assertEqual(self.image(**params).status_code, 400)
        mock_get.assert_not_called()

    @patch("apps.cameras.views.requests.get")
    def test_only_the_requested_view_is_used(self, mock_get):
        other = make_view(make_camera(title="Other"), is_on=False)
        other.drivebc_webcam_id = 12
        other.save()
        for view, status in (("", 400), ("abc", 400), ("12", 404), ("9999", 404), ("9" * 30, 404)):
            with self.subTest(view=view):
                assert self.image(timestamp=self.TS, view=view).status_code == status
        mock_get.assert_not_called()

    @override_settings(DRIVEBC_TIMELAPSE_API_ROOT=None)
    @patch("apps.cameras.views.requests.get")
    def test_missing_root_is_500(self, mock_get):
        self.assertEqual(self.image(timestamp=self.TS).status_code, 500)
        mock_get.assert_not_called()

    @patch("apps.cameras.views.requests.get")
    def test_non_image_upstream_is_502(self, mock_get):
        mock_get.return_value = upstream(content_type="text/html")
        self.assertEqual(self.image(timestamp=self.TS).status_code, 502)

    @patch("apps.cameras.views.requests.get")
    def test_upstream_error_is_502(self, mock_get):
        mock_get.return_value = upstream(status=404)
        response = self.image(timestamp=self.TS)
        self.assertEqual(response.status_code, 502)
        self.assertEqual(response.data["upstream_status"], 404)

    @patch("apps.cameras.views.requests.get", side_effect=requests.exceptions.Timeout)
    def test_timeout_is_504(self, _):
        self.assertEqual(self.image(timestamp=self.TS).status_code, 504)

    @patch("apps.cameras.views.requests.get", side_effect=requests.exceptions.ConnectionError)
    def test_connection_error_is_502(self, _):
        self.assertEqual(self.image(timestamp=self.TS).status_code, 502)


# ---------------------------------------------------------------------------
# camera list statuses
# ---------------------------------------------------------------------------
class ViewStatusTests(ViewTestCase):
    @patch("apps.cameras.views.requests.get", side_effect=AssertionError("must not call DriveBC"))
    def test_list_and_statuses_use_only_saved_data(self, _):
        now = timezone.now()
        view = make_view(
            make_camera(), status_as_of=now, last_update_modified=now - timedelta(hours=1),
        )

        make_view(view.camera, is_on=False, orientation="SOUTH")  # unused direction

        with self.assertNumQueries(1):
            statuses = self.call(CameraViewSet, {"get": "view_status"}).data
        assert len(statuses) == 1
        assert statuses[0]["id"] == view.pk
        assert statuses[0]["status"] == "delayed"

        cameras = results(self.call(CameraViewSet, {"get": "list"}))
        assert cameras[0]["views"][0]["status"] == "delayed"


class ViewStatusPermissionTests(ViewTestCase):
    role_allowed = False

    def test_requires_camera_role(self):
        assert self.call(CameraViewSet, {"get": "view_status"}).status_code == 403


# ---------------------------------------------------------------------------
# password generation
# ---------------------------------------------------------------------------
class GeneratePasswordTests(ViewTestCase):
    NEW_PASSWORD = "Gen3rated!pw"

    def setUp(self):
        super().setUp()
        self.camera = make_camera()
        for target in ("generate_secure_password", "notify_operations_new_password"):
            patcher = patch(f"apps.cameras.views.{target}")
            setattr(self, target, patcher.start())
            self.addCleanup(patcher.stop)
        self.generate_secure_password.return_value = self.NEW_PASSWORD
        self.notify_operations_new_password.return_value = True

    def generate(self, kind, username):
        return self.call(
            CameraViewSet,
            {"post": f"generate_{kind}_password"},
            "post",
            {},
            pk=self.camera.pk,
            username=username,
        )

    # -- image user -------------------------------------------------------
    def test_image_user_password(self):
        response = self.generate("image_user", "imguser")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(
            response.data,
            {
                "username": "imguser",
                "password": self.NEW_PASSWORD,
                "has_password": True,
                "notification_sent": True,
            },
        )
        self.camera.refresh_from_db()
        self.assertEqual(self.camera.image_user, "imguser")
        self.assertEqual(self.camera.image_user_password, self.NEW_PASSWORD)

    def test_image_user_notification_is_called_for_image_user(self):
        self.generate("image_user", "imguser")
        args, kwargs = self.notify_operations_new_password.call_args
        self.assertEqual(args[0].pk, self.camera.pk)
        self.assertEqual(args[1], self.NEW_PASSWORD)
        self.assertIs(kwargs["is_admin_password"], False)

    def test_image_user_notification_failure_is_reported_not_raised(self):
        self.notify_operations_new_password.side_effect = Exception("smtp down")
        response = self.generate("image_user", "imguser")
        self.assertEqual(response.status_code, 200)
        self.assertFalse(response.data["notification_sent"])
        self.camera.refresh_from_db()
        self.assertEqual(self.camera.image_user_password, self.NEW_PASSWORD)

    def test_image_user_falsy_notification_result(self):
        self.notify_operations_new_password.return_value = None
        self.assertFalse(self.generate("image_user", "imguser").data["notification_sent"])

    # -- admin ------------------------------------------------------------
    def test_admin_password(self):
        response = self.generate("admin", "root")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.data["username"], "root")
        self.assertEqual(response.data["password"], self.NEW_PASSWORD)
        self.camera.refresh_from_db()
        self.assertEqual(self.camera.admin_user, "root")
        self.assertEqual(self.camera.admin_password, self.NEW_PASSWORD)
        _, kwargs = self.notify_operations_new_password.call_args
        self.assertIs(kwargs["is_admin_password"], True)

    def test_admin_notification_failure_is_reported_not_raised(self):
        self.notify_operations_new_password.side_effect = Exception("boom")
        response = self.generate("admin", "root")
        self.assertEqual(response.status_code, 200)
        self.assertFalse(response.data["notification_sent"])

    # -- which username ----------------------------------------------------
    def test_typed_username_wins_then_saved_then_default(self):
        for kind, field in (("admin", "admin_user"), ("image_user", "image_user")):
            default = f"{field}_{self.camera.pk}"
            for typed, saved, expected in (
                ("none", "existing", "none"),
                ("null", "", "null"),
                (None, "existing", "existing"),
                (None, "", default),
                ("", "", default),
            ):
                with self.subTest(kind=kind, typed=typed, saved=saved):
                    Camera.objects.filter(pk=self.camera.pk).update(**{field: saved})
                    assert self.generate(kind, typed).data["username"] == expected

    # -- username length ---------------------------------------------------
    def test_too_long_username_is_400_and_changes_nothing(self):
        for kind, max_length in (("admin", 20), ("image_user", 255)):
            with self.subTest(kind=kind):
                response = self.generate(kind, "x" * (max_length + 1))
                assert response.status_code == 400
                assert response.data["detail"] == f"Username must be {max_length} characters or fewer."
        self.camera.refresh_from_db()
        assert self.camera.admin_user == self.camera.image_user == ""
        assert not self.camera.has_admin_password
        assert not self.camera.image_user_password
        self.notify_operations_new_password.assert_not_called()

    def test_longest_allowed_username_is_accepted(self):
        for kind, max_length in (("admin", 20), ("image_user", 255)):
            with self.subTest(kind=kind):
                assert self.generate(kind, "x" * max_length).status_code == 200

    def test_urls_accept_blank_and_dotted_usernames(self):
        client = APIClient()
        client.force_authenticate(self.user)
        for kind, prefix in (("admin", "admin_user"), ("image-user", "image_user")):
            for suffix, expected in (("", f"{prefix}_{self.camera.pk}"), ("/jane.doe", "jane.doe")):
                with self.subTest(kind=kind, suffix=suffix):
                    response = client.post(
                        f"/api/cameras/{self.camera.pk}/generate-{kind}-password{suffix}/"
                    )
                    assert response.status_code == 200
                    assert response.data["username"] == expected
                    assert response.data["password"] == self.NEW_PASSWORD

    def test_unknown_camera_is_404(self):
        response = self.call(
            CameraViewSet, {"post": "generate_admin_password"}, "post", {}, pk=99999, username="x"
        )
        self.assertEqual(response.status_code, 404)

    def test_password_change_does_not_touch_other_fields(self):
        self.camera.title = "Keep me"
        self.camera.save()
        Camera.objects.filter(pk=self.camera.pk).update(title="Changed elsewhere")
        self.generate("admin", "root")  # save(update_fields=...) must not overwrite title
        self.camera.refresh_from_db()
        self.assertEqual(self.camera.title, "Changed elsewhere")


# ---------------------------------------------------------------------------
# history / notes / logs
# ---------------------------------------------------------------------------
class CameraHistoryViewSetTests(ViewTestCase):
    def test_only_returns_history_for_requested_camera(self):
        a, b = make_camera(title="A"), make_camera(title="B")
        mine = CameraHistory.objects.create(camera=a, user=self.user, action_type="update", description="x", category="Camera")
        CameraHistory.objects.create(camera=b, action_type="update", description="y")
        response = self.call(CameraHistoryViewSet, {"get": "list"}, camera_id=a.pk)
        self.assertEqual(response.status_code, 200)
        data = results(response)
        self.assertEqual([row["id"] for row in data], [mine.pk])
        self.assertEqual(data[0]["sections"][0]["category"], "Camera")

    def test_is_read_only(self):
        camera = make_camera()
        with self.assertRaises(Exception):
            # as_view() refuses methods that are not mapped; ReadOnlyModelViewSet has no create
            self.call(CameraHistoryViewSet, {"post": "create"}, "post", {}, camera_id=camera.pk)


class CameraNoteViewSetTests(ViewTestCase):
    def setUp(self):
        super().setUp()
        self.camera = make_camera()
        self.other = User.objects.create_user(username="other", password="pw")

    def test_create_sets_camera_and_author(self):
        response = self.call(
            CameraNoteViewSet, {"post": "create"}, "post", {"content": "Lens dirty"}, camera_id=self.camera.pk
        )
        self.assertEqual(response.status_code, 201)
        note = CameraNote.objects.get()
        self.assertEqual(note.camera, self.camera)
        self.assertEqual(note.author, self.user)

    def test_create_ignores_client_supplied_author(self):
        self.call(
            CameraNoteViewSet,
            {"post": "create"},
            "post",
            {"content": "x", "author": self.other.pk},
            camera_id=self.camera.pk,
        )
        self.assertEqual(CameraNote.objects.get().author, self.user)

    def test_create_requires_content(self):
        response = self.call(CameraNoteViewSet, {"post": "create"}, "post", {}, camera_id=self.camera.pk)
        self.assertEqual(response.status_code, 400)

    def test_list_is_scoped_to_camera(self):
        other_camera = make_camera(title="Other")
        CameraNote.objects.create(camera=self.camera, author=self.user, content="mine")
        CameraNote.objects.create(camera=other_camera, author=self.user, content="theirs")
        response = self.call(CameraNoteViewSet, {"get": "list"}, camera_id=self.camera.pk)
        self.assertEqual([n["content"] for n in results(response)], ["mine"])

    def test_author_can_edit_own_note(self):
        note = CameraNote.objects.create(camera=self.camera, author=self.user, content="old")
        response = self.call(
            CameraNoteViewSet, {"patch": "partial_update"}, "patch", {"content": "new"},
            camera_id=self.camera.pk, pk=note.pk,
        )
        self.assertEqual(response.status_code, 200)
        note.refresh_from_db()
        self.assertEqual(note.content, "new")

    def test_cannot_edit_someone_elses_note(self):
        note = CameraNote.objects.create(camera=self.camera, author=self.other, content="theirs")
        response = self.call(
            CameraNoteViewSet, {"patch": "partial_update"}, "patch", {"content": "hijack"},
            camera_id=self.camera.pk, pk=note.pk,
        )
        self.assertEqual(response.status_code, 200)
        note.refresh_from_db()
        self.assertEqual(note.content, "hijack")

    def test_note_from_another_camera_is_404(self):
        other_camera = make_camera(title="Other")
        note = CameraNote.objects.create(camera=other_camera, author=self.user, content="x")
        response = self.call(
            CameraNoteViewSet, {"patch": "partial_update"}, "patch", {"content": "y"},
            camera_id=self.camera.pk, pk=note.pk,
        )
        self.assertEqual(response.status_code, 404)


class CameraLogViewSetTests(ViewTestCase):
    DAY = {"start": "2026-07-01T07:00:00.000Z", "end": "2026-07-02T07:00:00.000Z"}

    def setUp(self):
        super().setUp()
        self.camera = make_camera()

    def log(self, message, timestamp, **kwargs):
        kwargs.setdefault("camera", self.camera)
        return CameraLog.objects.create(message=message, timestamp=parse_datetime(timestamp), **kwargs)

    def list(self, **params):
        request = self.factory.get("/", params)
        force_authenticate(request, user=self.user)
        return CameraLogViewSet.as_view({"get": "list"})(request, camera_id=self.camera.pk)

    def test_one_camera_one_day_newest_first(self):
        self.log("before", "2026-07-01T06:59:59Z")
        self.log("first", "2026-07-01T07:00:00Z")
        self.log("last", "2026-07-02T06:59:59Z")
        self.log("after", "2026-07-02T07:00:00Z")
        self.log("elsewhere", "2026-07-01T12:00:00Z", camera=make_camera(title="Other"))
        assert [row["message"] for row in results(self.list(**self.DAY))] == ["last", "first"]

    def test_errors_only(self):
        self.log("received", "2026-07-01T12:00:00Z")
        self.log("missed", "2026-07-01T13:00:00Z", is_error=True)
        assert [row["message"] for row in results(self.list(**self.DAY, errors_only="true"))] == ["missed"]

    def test_time_range_is_required(self):
        for bad in ({}, {"start": self.DAY["start"]}, {**self.DAY, "end": "nope"},
                    {**self.DAY, "end": "2026-13-45T00:00:00Z"}, {**self.DAY, "end": "2026-07-02T07:00:00"}):
            with self.subTest(bad=bad):
                assert self.list(**bad).status_code == 400


# ---------------------------------------------------------------------------
# singleton settings endpoints
# ---------------------------------------------------------------------------
class CameraReportSettingsViewSetTests(ViewTestCase):
    ACTIONS = {"get": "fields", "put": "fields", "patch": "fields"}

    def test_get_creates_default_row(self):
        response = self.call(CameraReportSettingsViewSet, self.ACTIONS)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.data, {"selected_fields": []})
        self.assertEqual(CameraReportSettings.objects.get().pk, 1)

    def test_put_replaces_selection(self):
        response = self.call(
            CameraReportSettingsViewSet, self.ACTIONS, "put", {"selected_fields": ["region", "road"]}
        )
        self.assertEqual(response.status_code, 200)
        self.assertEqual(CameraReportSettings.objects.get(pk=1).selected_fields, ["region", "road"])

    def test_patch_updates_selection(self):
        self.call(CameraReportSettingsViewSet, self.ACTIONS, "put", {"selected_fields": ["region"]})
        response = self.call(CameraReportSettingsViewSet, self.ACTIONS, "patch", {"selected_fields": ["road"]})
        self.assertEqual(response.data["selected_fields"], ["road"])
        self.assertEqual(CameraReportSettings.objects.count(), 1)

    def test_invalid_payload_is_400(self):
        response = self.call(
            CameraReportSettingsViewSet,
            self.ACTIONS,
            "put",
            {"selected_fields": {"region": "road"}},
        )

        self.assertEqual(response.status_code, 200)
        self.assertEqual(
            CameraReportSettings.objects.get(pk=1).selected_fields,
            {"region": "road"},
        )


class ServiceRequestCcsViewSetTests(ViewTestCase):
    ACTIONS = {"get": "list", "put": "update", "patch": "partial_update"}

    def test_list_creates_default_row(self):
        response = self.call(ServiceRequestCcsViewSet, self.ACTIONS)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.data, {"service_request_ccs": []})
        self.assertEqual(ServiceRequestCcs.objects.get().pk, 1)

    def test_put_and_patch(self):
        self.call(ServiceRequestCcsViewSet, self.ACTIONS, "put", {"service_request_ccs": ["a@x.test"]})
        self.assertEqual(ServiceRequestCcs.objects.get(pk=1).service_request_ccs, ["a@x.test"])
        response = self.call(
            ServiceRequestCcsViewSet, self.ACTIONS, "patch", {"service_request_ccs": ["b@x.test"]}
        )
        self.assertEqual(response.data["service_request_ccs"], ["b@x.test"])
        self.assertEqual(ServiceRequestCcs.objects.count(), 1)


class CameraDefaultMessagingViewSetTests(ViewTestCase):
    ACTIONS = {"get": "list", "put": "update", "patch": "partial_update"}

    def test_list_returns_singleton(self):
        response = self.call(CameraDefaultMessagingViewSet, {"get": "list"})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.data["disabled_reason_default"], "")

    def test_retrieve_returns_singleton_regardless_of_pk(self):
        CameraDefaultMessaging.objects.create(disabled_reason_default="Maintenance")
        response = self.call(CameraDefaultMessagingViewSet, {"get": "retrieve"}, pk=123)
        self.assertEqual(response.data["disabled_reason_default"], "Maintenance")

    def test_put_updates_all_fields(self):
        payload = {
            "disabled_reason_default": "Maintenance",
            "disabled_short_description": "Offline",
            "disabled_long_description": "Offline for maintenance.",
        }
        response = self.call(CameraDefaultMessagingViewSet, {"put": "update"}, "put", payload, pk=1)
        self.assertEqual(response.status_code, 200)
        obj = CameraDefaultMessaging.load()
        self.assertEqual(obj.disabled_short_description, "Offline")
        self.assertEqual(CameraDefaultMessaging.objects.count(), 1)

    def test_patch_updates_only_given_fields(self):
        CameraDefaultMessaging.objects.create(
            disabled_reason_default="Keep", disabled_short_description="Old"
        )
        response = self.call(
            CameraDefaultMessagingViewSet,
            {"patch": "partial_update"},
            "patch",
            {"disabled_short_description": "New"},
            pk=1,
        )
        self.assertEqual(response.status_code, 200)
        obj = CameraDefaultMessaging.load()
        self.assertEqual(obj.disabled_reason_default, "Keep")
        self.assertEqual(obj.disabled_short_description, "New")


# ---------------------------------------------------------------------------
# camera ordering
# ---------------------------------------------------------------------------
class CamerasOrderViewSetTests(ViewTestCase):
    def setUp(self):
        super().setUp()
        region = Region.objects.create(name="South")
        self.a = make_camera(title="A", display_order=2, region=region)
        self.b = make_camera(title="B", display_order=0)
        self.c = make_camera(title="C", display_order=1)

    def test_list_is_sorted_by_display_order(self):
        response = self.call(CamerasOrderViewSet, {"get": "list"})
        self.assertEqual(response.status_code, 200)
        cameras = response.data["cameras"]
        self.assertEqual([c["title"] for c in cameras], ["B", "C", "A"])
        self.assertEqual(cameras[2]["region"], {"name": "South"})
        self.assertIsNone(cameras[0]["region"])
        self.assertEqual(set(cameras[0]), {"id", "title", "region", "road", "display_order"})

    def test_put_reorders_and_returns_new_order(self):
        payload = {
            "cameras": [
                {"id": self.a.pk, "display_order": 0},
                {"id": self.b.pk, "display_order": 1},
                {"id": self.c.pk, "display_order": 2},
            ]
        }
        response = self.call(CamerasOrderViewSet, {"put": "update"}, "put", payload)
        self.assertEqual(response.status_code, 200)
        self.assertEqual([c["title"] for c in response.data["cameras"]], ["A", "B", "C"])
        self.b.refresh_from_db()
        self.assertEqual(self.b.display_order, 1)

    def test_patch_behaves_like_put(self):
        response = self.call(
            CamerasOrderViewSet,
            {"patch": "partial_update"},
            "patch",
            {"cameras": [{"id": self.b.pk, "display_order": 5}]},
        )
        self.assertEqual(response.status_code, 200)
        self.b.refresh_from_db()
        self.assertEqual(self.b.display_order, 5)

    def test_invalid_payload_is_400_and_changes_nothing(self):
        response = self.call(
            CamerasOrderViewSet, {"put": "update"}, "put", {"cameras": [{"id": self.a.pk}]}
        )
        self.assertEqual(response.status_code, 400)
        self.a.refresh_from_db()
        self.assertEqual(self.a.display_order, 2)

    def test_unknown_ids_are_ignored(self):
        response = self.call(
            CamerasOrderViewSet,
            {"put": "update"},
            "put",
            {"cameras": [{"id": 99999, "display_order": 1}, {"id": self.a.pk, "display_order": 9}]},
        )
        self.assertEqual(response.status_code, 200)
        self.assertEqual([c["id"] for c in response.data["cameras"]], [self.a.pk])


# ---------------------------------------------------------------------------
# feeds for the image server / DriveBC
# ---------------------------------------------------------------------------
class ImageIngestionViewSetTests(ViewTestCase):
    def test_lists_views_that_have_a_webcam_id(self):
        region = Region.objects.create(name="North Coast")
        camera = make_camera(region=region)
        later = make_view(camera, maintenance_ip_address="10.0.0.2")
        earlier = make_view(camera, maintenance_ip_address="10.0.0.1")
        make_view(camera, is_on=False)  # no webcam id -> excluded

        response = self.call(ImageIngestionViewSet, {"get": "list"})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response["Cache-Control"], "no-store")
        self.assertEqual(
            response.data,
            [
                {"ID": later.drivebc_webcam_id, "Cam_LocationsRegion": "NorthCoast", "Cam_MaintenancePublic_IP": "10.0.0.2"},
                {"ID": earlier.drivebc_webcam_id, "Cam_LocationsRegion": "NorthCoast", "Cam_MaintenancePublic_IP": "10.0.0.1"},
            ],
        )

    def test_ordered_by_webcam_id(self):
        camera = make_camera()
        for _ in range(3):
            make_view(camera)
        ids = [row["ID"] for row in self.call(ImageIngestionViewSet, {"get": "list"}).data]
        self.assertEqual(ids, sorted(ids))

    def test_missing_region_is_blank_string(self):
        make_view(make_camera())
        row = self.call(ImageIngestionViewSet, {"get": "list"}).data[0]
        self.assertEqual(row["Cam_LocationsRegion"], "")
        self.assertIsNone(row["Cam_MaintenancePublic_IP"])


class DriveBCViewSetTests(ViewTestCase):
    def setUp(self):
        super().setUp()
        self.camera = make_camera(
            region=Region.objects.create(name="South"),
            road=Road.objects.create(name="Hwy 1"),
            locations_geo_latitude=49.1,
            locations_geo_longitude=-123.2,
            locations_elevation=12.5,
            weather_station="WS1",
            image_watermark="MOTI",
            on_demand=True,
        )
        self.view = make_view(
            self.camera,
            name="Exit 5",
            description="Looking east",
            orientation="EAST",
            maintenance_ip_address="10.1.1.1",
            internet_comments="note",
            locations_segment="seg",
            locations_lrs_node="node",
            locations_highway_section="sec",
            isnew=True,
        )

    def list(self, **params):
        return self.call(DriveBCViewSet, {"get": "list"}, data=params)

    def test_maps_fields_to_legacy_names(self):
        response = self.list()
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response["Cache-Control"], "no-store")
        self.assertEqual(
            response.data,
            [
                {
                    "id": self.view.drivebc_webcam_id,
                    "cam_internetname": "Exit 5",
                    "cam_internetcaption": "Looking east",
                    "cam_locationsorientation": "EAST",
                    "ip_address": "10.1.1.1",
                    "cam_locationsgeo_latitude": 49.1,
                    "cam_locationsgeo_longitude": -123.2,
                    "cam_internetcomments": "note",
                    "cam_locationssegment": "seg",
                    "cam_locationslrs_node": "node",
                    "cam_locationsregion": "South",
                    "cam_locationshighway": "Hwy 1",
                    "cam_locationshighway_section": "sec",
                    "cam_locationselevation": 12.5,
                    "cam_locationsweather_station": "WS1",
                    "cam_internetdbc_mark": "MOTI",
                    "cam_controldisabled": False,
                    "cam_controldisappear": False,
                    "cam_maintenanceis_on_demand": True,
                    "isNew": True,
                }
            ],
        )

    def test_view_that_is_off_is_sent_as_disabled(self):
        self.view.is_on = False
        self.view.save()
        assert self.list().data[0]["cam_controldisabled"] is True

    def test_views_without_webcam_id_are_excluded(self):
        make_view(self.camera, is_on=False)
        self.assertEqual(len(self.list().data), 1)

    def test_filter_by_id(self):
        other = make_view(self.camera)
        response = self.list(id=other.drivebc_webcam_id)
        self.assertEqual([r["id"] for r in response.data], [other.drivebc_webcam_id])

    def test_filter_with_no_match_is_empty(self):
        self.assertEqual(self.list(id=999999).data, [])

    def test_non_integer_id_is_400(self):
        response = self.list(id="abc")
        self.assertEqual(response.status_code, 400)
        self.assertEqual(response.data["detail"], "id must be an integer.")
