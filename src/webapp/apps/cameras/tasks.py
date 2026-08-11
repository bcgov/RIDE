import logging
from datetime import timedelta
from itertools import pairwise
from statistics import mean, stdev

import requests
from django.db import transaction
from django.utils import timezone
from django.utils.dateparse import parse_datetime
from huey import crontab
from huey.contrib.djhuey import db_periodic_task

from apps.cameras.models import CameraView, CameraLog, CommunicationType
from apps.cameras.moca import (
    fetch_moca_cameras,
    get_or_create_camera_type,
    normalize_mac,
)

logger = logging.getLogger(__name__)

URL = "https://www.drivebc.ca/api/webcams/"

ABBR = {
    "NORTH": "N",
    "SOUTH": "S",
    "EAST": "E",
    "WEST": "W",
    "NORTHEAST": "NE",
    "NORTHWEST": "NW",
    "SOUTHEAST": "SE",
    "SOUTHWEST": "SW",
}


def sync_webcam_logs():
    """Fetch DriveBC webcams and record status changes."""
    resp = requests.get(URL, timeout=(3, 10))
    resp.raise_for_status()

    data = resp.json()
    items = data if isinstance(data, list) else data.get("results", [])
    webcams = {str(w["id"]): w for w in items if "id" in w}

    pairs = CameraView.objects.filter(
        drivebc_webcam_id__isnull=False
    ).values_list("pk", "drivebc_webcam_id")

    processed = 0

    for pk, webcam_id in pairs.iterator():
        webcam = webcams.get(str(webcam_id))
        if webcam and process_webcam_view(pk, webcam):
            processed += 1

    # The list reaches us a minute or two late, so its newest image, not the clock,
    # tells how current it is.
    modified_times = [
        parse_datetime(w.get("last_update_modified") or "") for w in webcams.values()
    ]
    newest = max(filter(None, modified_times), default=None)
    if newest:
        CameraView.objects.filter(drivebc_webcam_id__in=webcams).update(
            status_as_of=min(newest, timezone.now())
        )

    logger.info("Webcam polling completed; logged %s status changes", processed)


def update_period(view):
    """Mean and standard deviation, in seconds, of the gaps between recent images.

    Same method as DriveBC: last 50 images, without the shortest and longest 12.5% of gaps.
    None when there are too few images.
    """
    times = CameraLog.objects.filter(view=view, is_error=False).order_by(
        "-timestamp"
    ).values_list("timestamp", flat=True)[:50]
    gaps = sorted((newer - older).total_seconds() for newer, older in pairwise(times))
    if len(gaps) < 3:
        return None

    trim = len(gaps) // 8
    gaps = gaps[trim:len(gaps) - trim]
    return mean(gaps), stdev(gaps)


def set_update_period(view, webcam):
    """Use the gaps RIDE has seen, or DriveBC's figures until there are enough images."""
    period = update_period(view)
    if period is None and webcam.get("update_period_mean"):
        period = webcam["update_period_mean"], webcam.get("update_period_stddev") or 0
    if period:
        view.update_period_mean, view.update_period_stddev = period


@transaction.atomic
def process_webcam_view(pk, webcam):
    view = (
        CameraView.objects.select_for_update()
        .select_related("camera")
        .get(pk=pk)
    )

    attempt = parse_datetime(webcam.get("last_update_attempt") or "")
    modified = parse_datetime(webcam.get("last_update_modified") or "")

    if attempt is None:
        return False

    saved_fields = [
        "last_update_attempt",
        "last_update_modified",
        "update_period_mean",
        "update_period_stddev",
    ]
    stored_attempt = view.last_update_attempt
    stored_modified = view.last_update_modified

    # First sighting: establish the baseline without creating a log.
    if stored_attempt is None or view.status_as_of is None:
        view.last_update_attempt = attempt
        view.last_update_modified = modified
        set_update_period(view, webcam)
        view.save(update_fields=saved_fields)
        return False

    # Ignore unchanged or older attempts.
    if attempt <= stored_attempt:
        return False

    got_image = modified is not None and (
        stored_modified is None or modified > stored_modified
    )

    label = ABBR.get(
        (view.orientation or "").upper(),
        view.orientation or "",
    )

    CameraLog.objects.get_or_create(
        camera=view.camera,
        view=view,
        timestamp=(modified if got_image else attempt) or timezone.now(),
        is_error=not got_image,
        defaults={
            "message": (
                f"{'Image received' if got_image else 'No image received'}"
                f" - {label}"
            )
        },
    )

    view.last_update_attempt = attempt
    if got_image:
        view.last_update_modified = modified
        set_update_period(view, webcam)

    view.save(update_fields=saved_fields)
    return True


@db_periodic_task(crontab(minute="*"))
def poll_webcam_logs():
    """Run the webcam status poll once per minute."""
    logger.info("Starting scheduled webcam status poll")

    try:
        sync_webcam_logs()
    except Exception:
        logger.exception("Scheduled webcam status poll failed")
        raise


# The Logs tab shows 30 days; the rest is for looking things up in the database
LOG_RETENTION = timedelta(days=60)


@db_periodic_task(crontab(minute="30", hour="3"))
def purge_old_camera_logs():
    deleted, _ = CameraLog.objects.filter(timestamp__lt=timezone.now() - LOG_RETENTION).delete()
    logger.info("Deleted %s old camera logs", deleted)


# ---------------------------------------------------------------------------
# MOCA sync: camera type, public/connection IP and MAC address (every 24 hours)
# ---------------------------------------------------------------------------
def _resolve_mac_change(camera, raw_mac, stats):
    """Return normalized MAC if changed, or increment invalid_mac stat."""
    if not raw_mac:
        return None
    mac = normalize_mac(raw_mac)
    if mac is None:
        stats["invalid_mac"] += 1
        return None
    if camera.mac_address != mac:
        return mac
    return None


def _resolve_comm_type_change(camera, comm_type_name):
    """Return CommunicationType instance if changed, else None."""
    if not comm_type_name:
        return None
    comm_type, _ = CommunicationType.objects.get_or_create(name=comm_type_name)
    if camera.communication_type_id != comm_type.pk:
        return comm_type
    return None


def _extract_moca_changes(camera, moca, stats):
    """Compare MOCA fields against a Camera instance and return a dict of updates."""
    changes = {}

    camera_type = get_or_create_camera_type(moca.get("camera_type"))
    if camera_type is not None and camera.camera_type_id != camera_type.pk:
        changes["camera_type"] = camera_type

    mac = _resolve_mac_change(camera, moca.get("mac_address"), stats)
    if mac:
        changes["mac_address"] = mac

    ip = moca.get("public_ip")
    if ip and str(camera.connection_ip_address or "") != ip:
        changes["connection_ip_address"] = ip

    serial = moca.get("serial_number")
    if serial and camera.serial_number != serial:
        changes["serial_number"] = serial

    modem_installed = moca.get("modem_installed")
    if modem_installed is not None and camera.modem_installed != modem_installed:
        changes["modem_installed"] = modem_installed

    comm_type = _resolve_comm_type_change(camera, moca.get("communication_type"))
    if comm_type is not None:
        changes["communication_type"] = comm_type

    return changes


def _apply_moca_update(view, moca, stats, dry_run):
    """Apply MOCA changes for a single camera view safely within a savepoint."""
    camera = view.camera
    try:
        changes = _extract_moca_changes(camera, moca, stats)
        if not changes:
            return

        logger.info(
            "MOCA sync: camera %s (legacy %s) changes: %s",
            camera.pk,
            view.drivebc_webcam_id,
            {k: str(v) for k, v in changes.items()},
        )
        stats["cameras_updated"] += 1
        if dry_run:
            return

        with transaction.atomic():  # savepoint: one bad camera doesn't stop the rest
            for field, value in changes.items():
                setattr(camera, field, value)
            camera.save(update_fields=list(changes))
    except Exception:
        stats["errors"] += 1
        logger.exception(
            "MOCA sync failed for camera %s (legacy %s)",
            camera.pk,
            view.drivebc_webcam_id,
        )


def sync_moca_camera_data(dry_run=False):
    """
    Pull the latest camera type, IP and MAC from MOCA and update Camera rows.

    Cameras are matched through their CameraViews' drivebc_webcam_id (the legacy
    ID that MOCA stores as "DrBC#<id>"). A camera with several legacy views is
    updated once, from the first view (lowest drivebc_webcam_id) MOCA knows.
    Blank MOCA values never overwrite existing data. Returns a stats dict.
    """
    moca_map = fetch_moca_cameras(write=lambda msg: logger.info(msg))

    stats = {
        "moca_records": len(moca_map),
        "cameras_checked": 0,
        "cameras_updated": 0,
        "no_moca_match": 0,
        "invalid_mac": 0,
        "errors": 0,
    }
    seen_cameras = set()

    views = (
        CameraView.objects.filter(drivebc_webcam_id__isnull=False)
        .select_related("camera")
        .order_by("camera_id", "drivebc_webcam_id")
    )

    for view in views.iterator():
        if view.camera_id in seen_cameras:
            continue

        moca = moca_map.get(str(view.drivebc_webcam_id))
        if not moca:
            stats["no_moca_match"] += 1
            continue

        seen_cameras.add(view.camera_id)
        stats["cameras_checked"] += 1
        _apply_moca_update(view, moca, stats, dry_run)

    logger.info("MOCA camera sync completed: %s", stats)
    return stats


@db_periodic_task(crontab(minute="0", hour="3"))  # daily at 03:00 (server time)
def sync_moca_camera_data_daily():
    """Refresh camera type / IP / MAC from MOCA once every 24 hours."""
    logger.info("Starting scheduled MOCA camera sync")

    try:
        sync_moca_camera_data()
    except Exception:
        logger.exception("Scheduled MOCA camera sync failed")
        raise