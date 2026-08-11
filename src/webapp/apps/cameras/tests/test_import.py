"""On/off and visibility from the legacy control panel must mean what they mean on DriveBC."""
from django.test import TestCase

from apps.cameras.management.commands.import_legacy_cameras import Command
from apps.cameras.models import CameraView


class ImportOnOffTests(TestCase):
    def import_view(self, legacy_id, disabled, disappear):
        command = Command()
        command.moca_map = {}
        command.invalid_ips, command.invalid_public_ips, command.invalid_macs = [], [], []
        row = {
            "ID": legacy_id,
            "Cam_InternetName": f"Cam {legacy_id}",
            "Cam_ControlDisabled": disabled,
            "Cam_ControlDisappear": disappear,
        }
        command._import_row(row, {}, {}, {}, {}, {}, {}, dry_run=False)
        return CameraView.objects.get(drivebc_webcam_id=legacy_id)

    def test_disabled_turns_the_view_off_but_keeps_it_visible(self):
        view = self.import_view(985, disabled=True, disappear=False)
        assert view.is_on is False
        assert view.camera.visible is True
        assert view.controldisappear is False

    def test_disappear_hides_the_camera_but_leaves_the_view_on(self):
        view = self.import_view(986, disabled=False, disappear=True)
        assert view.is_on is True
        assert view.camera.visible is False
        assert view.controldisappear is True
