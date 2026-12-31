from datetime import timedelta
from unittest.mock import patch, MagicMock
import requests
from django.test import TestCase
from django.utils import timezone
from apps.cameras.models import Camera, CameraView, CameraLog
from apps.cameras import tasks
from apps.cameras.tasks import (
    sync_webcam_logs,
    process_webcam_view,
    poll_webcam_logs,
    purge_old_camera_logs,
)

MODULE = "apps.cameras.tasks"


def iso(dt):
    return dt.isoformat()


def make_view(**kwargs):
    """Create a Camera + CameraView. Adjust required fields to your models."""
    camera = kwargs.pop("camera", None) or Camera.objects.create(
        title="Test Camera",
        description="Test Camera Description"
    )
    defaults = {
        "camera": camera,
        "drivebc_webcam_id": 100,
        "orientation": "NORTH",
        "last_update_attempt": None,
        "last_update_modified": None,
        "status_as_of": timezone.now(),
    }
    defaults.update(kwargs)
    return CameraView.objects.create(**defaults)


class ProcessWebcamViewTests(TestCase):
    def setUp(self):
        self.now = timezone.now().replace(microsecond=0)
        self.t0 = self.now - timedelta(minutes=10)
        self.t1 = self.now - timedelta(minutes=5)
        self.t2 = self.now

    def test_missing_attempt_returns_false_and_changes_nothing(self):
        view = make_view()
        result = process_webcam_view(view.pk, {"last_update_attempt": None})
        view.refresh_from_db()

        self.assertFalse(result)
        self.assertIsNone(view.last_update_attempt)
        self.assertEqual(CameraLog.objects.count(), 0)

    def test_first_sighting_sets_baseline_without_log(self):
        view = make_view()
        webcam = {
            "last_update_attempt": iso(self.t0),
            "last_update_modified": iso(self.t0),
        }

        self.assertFalse(process_webcam_view(view.pk, webcam))

        view.refresh_from_db()
        self.assertEqual(view.last_update_attempt, self.t0)
        self.assertEqual(view.last_update_modified, self.t0)
        self.assertEqual(CameraLog.objects.count(), 0)

    def test_unchanged_attempt_is_ignored(self):
        view = make_view(last_update_attempt=self.t1, last_update_modified=self.t0)
        webcam = {
            "last_update_attempt": iso(self.t1),
            "last_update_modified": iso(self.t1),
        }

        self.assertFalse(process_webcam_view(view.pk, webcam))
        self.assertEqual(CameraLog.objects.count(), 0)

    def test_older_attempt_is_ignored(self):
        view = make_view(last_update_attempt=self.t1, last_update_modified=self.t0)
        webcam = {"last_update_attempt": iso(self.t0), "last_update_modified": iso(self.t0)}

        self.assertFalse(process_webcam_view(view.pk, webcam))
        view.refresh_from_db()
        self.assertEqual(view.last_update_attempt, self.t1)

    def test_new_image_logs_success_and_updates_both_timestamps(self):
        view = make_view(last_update_attempt=self.t0, last_update_modified=self.t0)
        webcam = {"last_update_attempt": iso(self.t2), "last_update_modified": iso(self.t2)}

        self.assertTrue(process_webcam_view(view.pk, webcam))

        log = CameraLog.objects.get()
        self.assertFalse(log.is_error)
        self.assertEqual(log.timestamp, self.t2)
        self.assertEqual(log.message, "Image received - N")
        self.assertEqual(log.camera, view.camera)
        self.assertEqual(log.view, view)

        view.refresh_from_db()
        self.assertEqual(view.last_update_attempt, self.t2)
        self.assertEqual(view.last_update_modified, self.t2)

    def test_new_attempt_without_new_image_logs_error(self):
        view = make_view(last_update_attempt=self.t0, last_update_modified=self.t0)
        webcam = {
            "last_update_attempt": iso(self.t2),
            "last_update_modified": iso(self.t0),  # unchanged
        }

        self.assertTrue(process_webcam_view(view.pk, webcam))

        log = CameraLog.objects.get()
        self.assertTrue(log.is_error)
        self.assertEqual(log.timestamp, self.t2)  # uses attempt time
        self.assertEqual(log.message, "No image received - N")

        view.refresh_from_db()
        self.assertEqual(view.last_update_attempt, self.t2)
        self.assertEqual(view.last_update_modified, self.t0)  # not advanced

    def test_stored_modified_none_with_modified_counts_as_image(self):
        view = make_view(last_update_attempt=self.t0, last_update_modified=None)
        webcam = {"last_update_attempt": iso(self.t2), "last_update_modified": iso(self.t1)}

        process_webcam_view(view.pk, webcam)

        self.assertFalse(CameraLog.objects.get().is_error)

    def test_missing_modified_logs_error(self):
        view = make_view(last_update_attempt=self.t0, last_update_modified=self.t0)
        webcam = {"last_update_attempt": iso(self.t2), "last_update_modified": None}

        process_webcam_view(view.pk, webcam)

        self.assertTrue(CameraLog.objects.get().is_error)

    def test_orientation_labels(self):
        cases = [
            ("NORTH", "N"),
            ("southwest", "SW"),   # case-insensitive
            ("UP", "UP"),          # unknown passes through
            ("", ""),              # empty orientation
        ]
        for orientation, expected in cases:
            with self.subTest(orientation=orientation):
                CameraLog.objects.all().delete()
                view = make_view(
                    orientation=orientation,
                    last_update_attempt=self.t0,
                    last_update_modified=self.t0,
                )
                process_webcam_view(
                    view.pk,
                    {"last_update_attempt": iso(self.t2), "last_update_modified": iso(self.t2)},
                )
                self.assertEqual(
                    CameraLog.objects.get().message,
                    f"Image received - {expected}",
                )
                view.delete()

    def test_does_not_duplicate_existing_log(self):
        view = make_view(last_update_attempt=self.t0, last_update_modified=self.t0)
        CameraLog.objects.create(
            camera=view.camera, view=view, timestamp=self.t2,
            is_error=False, message="Image received - N",
        )
        webcam = {"last_update_attempt": iso(self.t2), "last_update_modified": iso(self.t2)}

        process_webcam_view(view.pk, webcam)

        self.assertEqual(CameraLog.objects.count(), 1)


class SyncWebcamLogsTests(TestCase):
    def setUp(self):
        self.now = timezone.now().replace(microsecond=0)
        self.old = self.now - timedelta(minutes=10)

    def _mock_response(self, payload):
        resp = MagicMock()
        resp.json.return_value = payload
        resp.raise_for_status.return_value = None
        return resp

    @patch(f"{MODULE}.requests.get")
    def test_list_payload_processes_matching_views(self, mock_get):
        view = make_view(drivebc_webcam_id=1,
                         last_update_attempt=self.old, last_update_modified=self.old)
        mock_get.return_value = self._mock_response([
            {"id": 1, "last_update_attempt": iso(self.now), "last_update_modified": iso(self.now)},
        ])

        sync_webcam_logs()

        mock_get.assert_called_once_with(tasks.URL, timeout=(3, 10))
        self.assertEqual(CameraLog.objects.filter(view=view).count(), 1)

    @patch(f"{MODULE}.requests.get")
    def test_dict_payload_with_results_key(self, mock_get):
        make_view(drivebc_webcam_id=1,
                  last_update_attempt=self.old, last_update_modified=self.old)
        mock_get.return_value = self._mock_response({
            "results": [
                {"id": 1, "last_update_attempt": iso(self.now), "last_update_modified": iso(self.now)},
            ]
        })

        sync_webcam_logs()

        self.assertEqual(CameraLog.objects.count(), 1)

    @patch(f"{MODULE}.requests.get")
    def test_views_without_matching_webcam_or_id_are_skipped(self, mock_get):
        make_view(drivebc_webcam_id=999,
                  last_update_attempt=self.old, last_update_modified=self.old)
        make_view(drivebc_webcam_id=None)
        mock_get.return_value = self._mock_response([
            {"id": 1, "last_update_attempt": iso(self.now), "last_update_modified": iso(self.now)},
        ])

        sync_webcam_logs()

        self.assertEqual(CameraLog.objects.count(), 0)

    @patch(f"{MODULE}.requests.get")
    def test_webcam_entries_without_id_are_ignored(self, mock_get):
        mock_get.return_value = self._mock_response([{"foo": "bar"}])
        sync_webcam_logs()  # should not raise
        self.assertEqual(CameraLog.objects.count(), 0)

    @patch(f"{MODULE}.requests.get")
    def test_http_error_propagates(self, mock_get):
        resp = MagicMock()
        resp.raise_for_status.side_effect = requests.HTTPError("500")
        mock_get.return_value = resp

        with self.assertRaises(requests.HTTPError):
            sync_webcam_logs()

    @patch(f"{MODULE}.requests.get", side_effect=requests.Timeout)
    def test_timeout_propagates(self, _mock_get):
        with self.assertRaises(requests.Timeout):
            sync_webcam_logs()

    @patch(f"{MODULE}.requests.get")
    def test_id_type_mismatch_is_handled(self, mock_get):
        """API returns string ids, DB stores ints (or vice versa)."""
        make_view(drivebc_webcam_id=1,
                  last_update_attempt=self.old, last_update_modified=self.old)
        mock_get.return_value = self._mock_response([
            {"id": "1", "last_update_attempt": iso(self.now), "last_update_modified": iso(self.now)},
        ])

        sync_webcam_logs()

        self.assertEqual(CameraLog.objects.count(), 1)


class CameraStatusTests(TestCase):
    """The status shown in the camera list, worked out from RIDE's own data."""

    def setUp(self):
        self.now = timezone.now().replace(microsecond=0)

    def poll(self, *webcams, **fields):
        response = MagicMock()
        response.json.return_value = [
            {"id": pk, "last_update_attempt": iso(at), "last_update_modified": iso(at), **fields}
            for pk, at in webcams
        ]
        with patch(f"{MODULE}.requests.get", return_value=response):
            sync_webcam_logs()

    def status(self, age, **kwargs):
        kwargs.setdefault("status_as_of", self.now)
        return CameraView(last_update_modified=self.now - timedelta(seconds=age), **kwargs).status

    def test_limits_match_drivebc(self):
        assert self.status(330) == ""
        assert self.status(331) == "stale"
        assert self.status(600) == "stale"
        assert self.status(601) == "delayed"
        assert self.status(500, update_period_stddev=100) == ""
        assert self.status(501, update_period_stddev=100) == "stale"

    def test_unavailable_when_not_checked_recently(self):
        assert self.status(0, status_as_of=self.now - timedelta(minutes=6)) == "unavailable"
        assert self.status(0, status_as_of=None) == "unavailable"

    def test_switched_off_view_has_no_status(self):
        assert self.status(0, status_as_of=None, is_on=False) == ""
        assert self.status(90 * 24 * 3600, is_on=False) == ""

    def test_late_list_does_not_make_cameras_stale(self):
        """The list can arrive minutes late; ages count from its newest image."""
        view = make_view(drivebc_webcam_id=1)
        self.poll((1, self.now - timedelta(minutes=6)), (2, self.now - timedelta(minutes=2)))
        view.refresh_from_db()
        assert view.status_as_of == self.now - timedelta(minutes=2)
        assert view.status == ""

    def test_frozen_list_becomes_unavailable(self):
        view = make_view(drivebc_webcam_id=1)
        self.poll((1, self.now - timedelta(minutes=10)))
        view.refresh_from_db()
        assert view.status == "unavailable"

    def test_views_missing_from_the_list_are_not_marked_checked(self):
        old = self.now - timedelta(hours=1)
        view = make_view(drivebc_webcam_id=999, status_as_of=old)
        self.poll((1, self.now))
        view.refresh_from_db()
        assert view.status_as_of == old

    def test_first_check_takes_the_real_image_time(self):
        """New rows start with "now", which would hide that a camera is already dead."""
        view = make_view(
            drivebc_webcam_id=1, status_as_of=None,
            last_update_attempt=self.now, last_update_modified=self.now,
        )
        dead_since = self.now - timedelta(days=2)
        self.poll((1, dead_since), (2, self.now))
        view.refresh_from_db()
        assert view.last_update_modified == dead_since
        assert view.status == "delayed"

    def test_period_is_learned_from_saved_images_without_outliers(self):
        start = self.now - timedelta(hours=10)
        view = make_view(drivebc_webcam_id=1, last_update_attempt=start, last_update_modified=start)
        # 9 gaps: eight of 15 minutes, and one outage of 5 hours that gets trimmed
        minutes = [0, 15, 30, 45, 60, 360, 375, 390, 405, 420]
        for m in minutes[:-1]:
            CameraLog.objects.create(
                camera=view.camera, view=view, message="x", timestamp=start + timedelta(minutes=m),
            )
        self.poll((1, start + timedelta(minutes=minutes[-1])), update_period_mean=60)
        view.refresh_from_db()
        assert view.update_period_mean == 900
        assert view.update_period_stddev == 0

    def test_slow_camera_is_not_stale_before_ride_has_seen_enough_images(self):
        period = {"update_period_mean": 1477, "update_period_stddev": 448}
        first = make_view(drivebc_webcam_id=1, status_as_of=None)
        old = self.now - timedelta(hours=1)
        known = make_view(drivebc_webcam_id=2, last_update_attempt=old, last_update_modified=old)

        sent = self.now - timedelta(minutes=11)
        self.poll((1, sent), (2, sent), (3, self.now), **period)

        for view in (first, known):
            view.refresh_from_db()
            assert (view.update_period_mean, view.update_period_stddev) == (1477, 448)
            assert view.status == ""

    def test_period_keeps_default_when_drivebc_has_none(self):
        old = self.now - timedelta(hours=1)
        view = make_view(drivebc_webcam_id=1, last_update_attempt=old, last_update_modified=old)
        self.poll((1, self.now))
        view.refresh_from_db()
        assert view.update_period_mean == 300


class PurgeOldCameraLogsTests(TestCase):
    def test_keeps_60_days(self):
        view = make_view()
        for days in (0, 59, 61, 400):
            CameraLog.objects.create(
                camera=view.camera, view=view, message=str(days),
                timestamp=timezone.now() - timedelta(days=days),
            )
        purge_old_camera_logs.call_local()
        assert set(CameraLog.objects.values_list("message", flat=True)) == {"0", "59"}


class PollWebcamLogsTests(TestCase):
    @patch(f"{MODULE}.sync_webcam_logs")
    def test_calls_sync(self, mock_sync):
        poll_webcam_logs.call_local()
        mock_sync.assert_called_once()

    @patch(f"{MODULE}.sync_webcam_logs", side_effect=RuntimeError("boom"))
    def test_logs_and_reraises(self, _mock_sync):
        with self.assertLogs(MODULE, level="ERROR") as cm:
            with self.assertRaises(RuntimeError):
                poll_webcam_logs.call_local()
        self.assertTrue(any("failed" in m for m in cm.output))