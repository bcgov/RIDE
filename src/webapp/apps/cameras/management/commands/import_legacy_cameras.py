"""
Management command: one-time import of legacy camera data from the MSSQL
`Cams_Live` (+ `Regions_Live`, `Highways_Live`, `Cam_Maintenance`, `Cams`)
tables into the Django (Postgres) database.

Legacy rows that share the same latitude/longitude are merged into ONE
Camera with several CameraViews (one view per legacy row).

Camera types, MAC address, serial number, make and public IP come from the
MOCA Dataverse Web API (see apps/cameras/moca.py, shared with the daily huey
sync task). Camera types are created as CameraType rows, then assigned to each
Camera.

Source tables for the hardware / communication fields:
    - `Cams` (NOT Cams_Live, NOT Cam_Maintenance) supplies:
        Cam_MaintenanceIs_On_Demand, Cam_MaintenanceCamera_Make,
        Cam_MaintenancePublic_IP, Cam_MaintenanceUploads_Every,
        Cam_MaintenanceComm_Tech, Cam_MaintenanceComm_Device,
        Cam_MaintenanceService_Provider,
        Cam_InstallationActivation_Month/Day/Year
    - `Cam_Maintenance` is now only used for the antenna and the MAC/serial.

Environment variables:
    Legacy MSSQL:
        LEGACY_SQL_SERVER_HOST, LEGACY_SQL_SERVER_USER,
        LEGACY_SQL_SERVER_PASSWORD
        LEGACY_SQL_SERVER_DB
    MOCA Dataverse:
        AZURE_TENANT_ID, AZURE_CLIENT_ID, AZURE_CLIENT_SECRET,
        DATAVERSE_URL   (e.g. https://moca-dev.crm3.dynamics.com)

Usage:
    python manage.py import_legacy_cameras --dry-run
    python manage.py import_legacy_cameras --limit 50 --dry-run
    python manage.py import_legacy_cameras --limit 5 --dry-run --print-moca   # show raw MOCA data
    python manage.py import_legacy_cameras

Requires the `pyodbc` and `requests` packages and an ODBC driver for SQL
Server installed on the machine/container this runs on.
"""

import os
from datetime import datetime
from django.utils import timezone
import pyodbc
from django.core.management.base import BaseCommand, CommandError
from django.db import transaction
from apps.cameras.models import (
    Antenna,
    BusinessArea,
    Camera,
    CameraMake,
    CameraView,
    CommunicationDevice,
    CommunicationType,
    ElectricalContractor,
    PowerSource,
    Region,
    Road,
    RoadMaintenanceContractor,
    ServiceProvider,
)
from apps.cameras.moca import (
    clean_ip,
    clean_str,
    fetch_moca_cameras,
    get_or_create_camera_type,
    normalize_mac,
    to_int_or_none,
)
from collections import defaultdict
import re

# The 8 view slots every camera gets.
ORIENTATION_CODES = ["N", "S", "E", "W", "NE", "NW", "SE", "SW"]

ORIENTATION_ALIASES = {
    "NORTH": "N", "SOUTH": "S", "EAST": "E", "WEST": "W",
    "NORTHEAST": "NE", "NORTHWEST": "NW",
    "SOUTHEAST": "SE", "SOUTHWEST": "SW",
}

MAX_REPORTED_ISSUES = 20  # how many individual problems are printed per category


def normalize_orientation(value):
    """'North', 'north-east', 'ne' -> 'N', 'NE', 'NE'. Unknown values pass through."""
    v = clean_str(value, 50).upper().replace("-", "").replace("_", "").replace(" ", "")
    return ORIENTATION_ALIASES.get(v, v)


# ---------------------------------------------------------------------------
# Regions_Live: ID, Name, seq, abbrev, upsize_ts -- confirmed schema.
# Highways_Live: ID, Hwy_Number, Section, Number, Description, seq,
# upsize_ts -- confirmed schema. There's no Name column, and each row is a
# highway *section*, so multiple rows share the same Hwy_Number. Since the
# Road model has no "section" concept, sections with the same Hwy_Number
# are collapsed into a single Road below (see _import_row).
# ---------------------------------------------------------------------------
REGION_QUERY = "SELECT [ID], [Name] FROM [WEBCAM_TST].[dbo].[Regions_Live]"
ROAD_QUERY = "SELECT [ID], [Hwy_Number], [Section], [Description] FROM [WEBCAM_TST].[dbo].[Highways_Live]"
BUSINESS_AREA_QUERY = """
SELECT [ID], [Name], [Description]
FROM [WEBCAM_TST].[dbo].[Business_Areas]
"""
CAMERA_MAKE_QUERY = "SELECT [ID] FROM [WEBCAM_TST].[dbo].[Camera_Makes]"

# Cam_Maintenance is now only used for the antenna and the serial/MAC.
# (Cam_Make, Comm_Tech, Comm_Device and Provider now come from `Cams`.)
# Rows are matched to Cams_Live via
# Cam_Maintenance.Serial_MAC <-> Cams_Live.Cam_MaintenanceSN.
MAINTENANCE_QUERY = """
SELECT [ID]
      ,[Serial_MAC]
      ,[Antenna]
  FROM [WEBCAM_TST].[dbo].[Cam_Maintenance]
  ORDER BY [ID]
"""

# ORDER BY [ID] makes the import deterministic: when several legacy rows share
# a location, the lowest ID always supplies the camera-level fields.
#
# NOTE: the following columns were REMOVED from this query because they are now
# read from the `Cams` table (see CAMS_EXTRA_QUERY):
#   Cam_MaintenanceCamera_Make, Cam_MaintenanceUploads_Every,
#   Cam_MaintenanceComm_Tech, Cam_MaintenanceComm_Device,
#   Cam_MaintenanceService_Provider, Cam_MaintenanceIs_On_Demand,
#   Cam_InstallationActivation_Month/Day/Year
CAMS_QUERY = """
SELECT [ID]
      ,[Cam_InternetName]
      ,[Cam_InternetCaption]
      ,[Cam_InternetCredit]
      ,[Cam_InternetComments]
      ,[Cam_InternetWebsite_URL]
      ,[Cam_InternetGetfile2_URL]
      ,[Cam_InternetDriveBC_URL]
      ,[Cam_InternetDBC_Mark]
      ,[Cam_LocationsRegion]
      ,[Cam_LocationsBusiness_Area]
      ,[Cam_LocationsHighway]
      ,[Cam_LocationsHighway_Section]
      ,[Cam_LocationsOrientation]
      ,[Cam_LocationsElevation]
      ,[Cam_LocationsSegment]
      ,[Cam_LocationsLRS_Node]
      ,[Cam_LocationsGeo_Latitude]
      ,[Cam_LocationsGeo_Longitude]
      ,[Cam_LocationsWeather_Station]
      ,[Cam_MaintenanceSN]
      ,[Cam_MaintenanceCredentials]
      ,[Cam_MaintenanceModem_IP]
      ,[Cam_MaintenanceAntennae]
      ,[Cam_MaintenanceModem_ESN]
      ,[Cam_MaintenanceModem_Phone]
      ,[Cam_MaintenanceBaud_Rate]
      ,[Cam_MaintenanceMonth_Installed]
      ,[Cam_MaintenanceDay_Installed]
      ,[Cam_MaintenanceYear_Installed]
      ,[Cam_MaintenanceMonth_Modem]
      ,[Cam_MaintenanceDay_Modem]
      ,[Cam_MaintenanceYear_Modem]
      ,[Cam_HydroPower_Source]
      ,[Cam_ControlShort_Message]
      ,[Cam_ControlLong_Message]
      ,[Cam_ControlDisabled]
      ,[Cam_ControlDisappear]
      ,[Cam_InternetOn_Demand_Username]
      ,[Cam_InternetOn_Demand_Password]
      ,[isNew]
      ,[seq]
  FROM [WEBCAM_TST].[dbo].[Cams_Live]
  ORDER BY [ID]
"""

# Extra per-camera info that only exists on the `Cams` table: road maintenance
# owner, electrical (hydro technical) contact, power source, and (new) the
# hardware / communication fields. Keyed by the legacy camera ID, so this
# assumes Cams.ID matches Cams_Live.ID.
CAMS_EXTRA_QUERY = """
SELECT [ID]
      ,[Cam_MaintenanceOwner]
      ,[Cam_HydroTechnical_Contact]
      ,[Cam_HydroPower_Source]
      ,[Cam_MaintenanceMonth_Installed]
      ,[Cam_MaintenanceDay_Installed]
      ,[Cam_MaintenanceYear_Installed]
      ,[Cam_MaintenanceMonth_Modem]
      ,[Cam_MaintenanceDay_Modem]
      ,[Cam_MaintenanceYear_Modem]
      ,[Cam_MaintenanceModem_IP]
      ,[Cam_MaintenanceIs_On_Demand]
      ,[Cam_MaintenanceCamera_Make]
      ,[Cam_MaintenancePublic_IP]
      ,[Cam_MaintenanceUploads_Every]
      ,[Cam_MaintenanceComm_Tech]
      ,[Cam_MaintenanceComm_Device]
      ,[Cam_MaintenanceService_Provider]
      ,[Cam_InstallationActivation_Month]
      ,[Cam_InstallationActivation_Day]
      ,[Cam_InstallationActivation_Year]
  FROM [WEBCAM_TST].[dbo].[Cams]
"""
CONTACTS_QUERY = "SELECT [ID], [Alias], [Organization] FROM [WEBCAM_TST].[dbo].[Contacts]"

def strip_trailing_suffix(s: str) -> str:
    head, sep, tail = s.rpartition("-")
    if sep and head[-1:].isspace() and tail[:1].isspace() and len(tail) > 1:
        return head.rstrip()
    return s

def strip_cam_suffix(name):
    if not name:
        return name
    return strip_trailing_suffix(str(name)).strip()

def to_float_or_none(value):
    if value in (None, ""):
        return None
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


def location_key(row):
    """Rounded (lat, lon) tuple, or None if the row has no usable coordinates."""
    lat = to_float_or_none(row.get("Cam_LocationsGeo_Latitude"))
    lon = to_float_or_none(row.get("Cam_LocationsGeo_Longitude"))
    if lat is None or lon is None or (lat == 0 and lon == 0):
        return None  # never merge cameras that have no real location
    # Rounding avoids float noise (49.1234560001 vs 49.123456)
    return (round(lat, 6), round(lon, 6))


def get_legacy_connection():
    try:
        server = os.environ["LEGACY_SQL_SERVER_HOST"]
        user = os.environ["LEGACY_SQL_SERVER_USER"]
        password = os.environ["LEGACY_SQL_SERVER_PASSWORD"]

    except KeyError as exc:
        raise CommandError(f"Missing required environment variable: {exc}") from exc

    database = os.environ.get("LEGACY_SQL_SERVER_DB", "WEBCAM_TST")
    driver = os.environ.get("LEGACY_SQL_SERVER_DRIVER", "{ODBC Driver 18 for SQL Server}")

    conn_str = (
        f"DRIVER={driver};SERVER={server};DATABASE={database};"
        f"UID={user};PWD={password};"
        f"Encrypt=yes;TrustServerCertificate=yes"
    )
    return pyodbc.connect(conn_str)


MONTH_NAMES = {
    "JAN": 1, "FEB": 2, "MAR": 3, "APR": 4, "MAY": 5, "JUN": 6,
    "JUL": 7, "AUG": 8, "SEP": 9, "OCT": 10, "NOV": 11, "DEC": 12,
}


def parse_date(year, month, day):
    """Builds a timezone-aware datetime from separate legacy year/month/day columns."""
    if isinstance(month, str) and month.strip()[:3].upper() in MONTH_NAMES:
        month = MONTH_NAMES[month.strip()[:3].upper()]

    year, month, day = to_int_or_none(year), to_int_or_none(month), to_int_or_none(day)
    if not year or not month or not day:
        return None
    if year < 100:  # 98 -> 1998, 12 -> 2012
        year += 2000 if year < 70 else 1900
    try:
        return timezone.make_aware(datetime(year, month, day, 12, 0))
    except ValueError:  # e.g. Feb 30
        return None


def normalize_key(value):
    """
    Join key for Cams_Live.Cam_MaintenanceSN <-> Cam_Maintenance.Serial_MAC.
    Uppercase and drop everything except letters/digits, so
    '00:40:8c:7d:d4:76', '00-40-8C-7D-D4-76' and '00408C7DD476' all match.
    """
    return re.sub(r"[^0-9A-Za-z]", "", clean_str(value)).upper()


def get_or_create_named(model, name):
    """Returns a `model` instance with the given name, or None for blank names."""
    name = clean_str(name)
    if not name:
        return None
    obj, _ = model.objects.get_or_create(name=name)
    return obj


def get_extra(row, cams_extra_map):
    """The `Cams` table record for this legacy row ({} if there isn't one)."""
    return cams_extra_map.get(row.get("ID")) or {}


def get_modem_installed(row, cams_extra_map):
    extra = get_extra(row, cams_extra_map)
    return parse_date(
        extra.get("Cam_MaintenanceYear_Modem"),
        extra.get("Cam_MaintenanceMonth_Modem"),
        extra.get("Cam_MaintenanceDay_Modem"),
    )


def get_camera_activated(row, cams_extra_map):
    """
    Activation date from Cams.Cam_InstallationActivation_Year/Month/Day.
    Returns an aware datetime or None.
    """
    extra = get_extra(row, cams_extra_map)
    return parse_date(
        extra.get("Cam_InstallationActivation_Year"),
        extra.get("Cam_InstallationActivation_Month"),
        extra.get("Cam_InstallationActivation_Day"),
    )

def rows_as_dicts(cursor):
    columns = [column[0] for column in cursor.description]
    return [dict(zip(columns, row)) for row in cursor.fetchall()]


class Command(BaseCommand):
    help = (
        "One-time import of legacy camera data from the MSSQL Cams_Live table. "
        "Legacy rows at the same lat/lon become one Camera with multiple CameraViews. "
        "Camera types are populated from the MOCA Dataverse API."
    )

    def add_arguments(self, parser):
        parser.add_argument(
            "--dry-run",
            action="store_true",
            help="Parse and report without writing to the database (rolls back the transaction).",
        )
        parser.add_argument(
            "--limit",
            type=int,
            default=None,
            help="Only process the first N legacy rows (useful for testing the mapping).",
        )
        parser.add_argument(
            "--print-moca",
            action="store_true",
            help="Print every raw record returned by the MOCA API (for verification).",
        )

    def handle(self, *args, **options):
        dry_run = options["dry_run"]
        self.invalid_ips = []
        self.invalid_public_ips = []
        self.invalid_macs = []
        self.moca_map = {}

        data = self._load_legacy_data(options["limit"])
        self._load_moca_map(options["print_moca"])
        self._warn_unresolved_contacts(data)
        self._print_fetch_summary(data)

        stats = self._import_rows(data, dry_run)
        self._print_results(stats)

    # ------------------------------------------------------------------
    # handle() helpers
    # ------------------------------------------------------------------
    def _load_legacy_data(self, limit):
        """Reads every legacy lookup table plus the Cams_Live rows."""
        conn = get_legacy_connection()
        try:
            return {
                "region_map": self._load_lookup(conn, REGION_QUERY),
                "road_map": self._load_lookup(conn, ROAD_QUERY),
                "business_area_map": self._load_lookup(conn, BUSINESS_AREA_QUERY),
                "camera_make_map": self._load_lookup(conn, CAMERA_MAKE_QUERY),
                "maintenance_map": self._load_maintenance(conn),
                "contacts_map": self._load_lookup(conn, CONTACTS_QUERY),
                "cams_extra_map": self._load_lookup(conn, CAMS_EXTRA_QUERY),
                "rows": self._load_cams(conn, limit),
            }
        finally:
            conn.close()

    def _load_moca_map(self, print_raw):
        # MOCA is optional enrichment: if it is unreachable (or the Dataverse
        # environment variables are missing), the import still runs and camera
        # types are simply left blank.
        try:
            self.moca_map = fetch_moca_cameras(
                print_raw=print_raw,
                write=self.stdout.write,
            )
            source = os.environ.get("DATAVERSE_URL", "MOCA Dataverse")
            self.stdout.write(
                f"Fetched {len(self.moca_map)} MOCA camera records ({source})."
            )
        except Exception as exc:  # noqa: BLE001
            self.moca_map = {}
            self.stdout.write(self.style.WARNING(
                f"MOCA unavailable, camera types left blank: {exc}"
            ))

    def _warn_unresolved_contacts(self, data):
        unresolved = self._resolve_contact_orgnizations(
            data["cams_extra_map"], data["contacts_map"]
        )
        if unresolved:
            self.stdout.write(self.style.WARNING(
                f"{unresolved} cameras reference a technical contact "
                f"ID that was not found in Contacts (left blank)."
            ))

    def _print_fetch_summary(self, data):
        self.stdout.write(
            f"Fetched {len(data['rows'])} legacy camera rows, "
            f"{len(data['region_map'])} regions, {len(data['road_map'])} roads, "
            f"{len(data['business_area_map'])} business areas, "
            f"{len(data['camera_make_map'])} camera makes, "
            f"{len(data['maintenance_map'])} maintenance records, "
            f"{len(data['cams_extra_map'])} Cams records (contractor/power/hardware/comms)."
        )

    def _import_rows(self, data, dry_run):
        """Imports every legacy row inside one transaction; returns a stats dict."""
        stats = {
            "cameras": 0,
            "views": 0,
            "already_imported": 0,
            "skipped": 0,
            "errors": [],
            "placeholder_views": 0,
        }
        camera_cache = {}  # (lat, lon) -> Camera

        with transaction.atomic():
            for row in data["rows"]:
                self._import_row_safely(row, data, camera_cache, dry_run, stats)

            if dry_run:
                self.stdout.write(self.style.WARNING("Dry run: rolling back transaction."))
                transaction.set_rollback(True)
            else:
                stats["placeholder_views"] = self._create_placeholder_views()

        return stats

    def _import_row_safely(self, row, data, camera_cache, dry_run, stats):
        """Imports one row in its own savepoint; failures are collected, not raised."""
        try:
            with transaction.atomic():  # per-row savepoint
                new_camera, new_view = self._import_row(
                    row,
                    data["region_map"],
                    data["road_map"],
                    data["business_area_map"],
                    data["maintenance_map"],
                    data["cams_extra_map"],
                    camera_cache,
                    dry_run,
                )
        except Exception as exc:  # noqa: BLE001 - collect and continue past bad rows
            stats["skipped"] += 1
            stats["errors"].append((row.get("ID"), str(exc)))
            return

        stats["cameras"] += int(new_camera)
        stats["views"] += int(new_view)
        if not new_view:
            stats["already_imported"] += 1

    def _print_results(self, stats):
        self.stdout.write(
            self.style.SUCCESS(
                f"Imported {stats['cameras']} cameras with {stats['views']} views, "
                f"{stats['placeholder_views']} empty placeholder views, "
                f"skipped {stats['skipped']} (errors), "
                f"{stats['already_imported']} already imported."
            )
        )
        self._report_errors(stats["errors"])
        self._report_invalid(
            self.invalid_ips, "invalid maintenance IP", "maintenance IPs"
        )
        self._report_invalid(
            self.invalid_public_ips, "invalid public IP", "public IPs"
        )
        if self.invalid_macs:
            self.stdout.write(
                f"{len(self.invalid_macs)} MAC addresses were invalid and left blank"
            )

    def _report_errors(self, errors):
        for legacy_id, message in errors[:MAX_REPORTED_ISSUES]:
            self.stdout.write(self.style.WARNING(f"  legacy ID {legacy_id}: {message}"))
        if len(errors) > MAX_REPORTED_ISSUES:
            self.stdout.write(f"  ... and {len(errors) - MAX_REPORTED_ISSUES} more errors")

    def _report_invalid(self, items, detail_label, summary_label):
        for legacy_id, raw in items[:MAX_REPORTED_ISSUES]:
            self.stdout.write(
                self.style.WARNING(f"  {detail_label}, legacy ID {legacy_id}: {raw!r}")
            )
        if items:
            self.stdout.write(
                f"{len(items)} {summary_label} were invalid and left blank"
            )

    @staticmethod
    def _load_lookup(conn, query):
        cursor = conn.cursor()
        cursor.execute(query)
        rows = rows_as_dicts(cursor)
        # Keyed by the legacy table's ID column for FK resolution below.
        return {row["ID"]: row for row in rows}

    @staticmethod
    def _load_maintenance(conn):
        """
        Cam_Maintenance rows keyed by normalised Serial_MAC. If several rows
        share a serial, the lowest ID wins (query is ordered by ID).
        """
        cursor = conn.cursor()
        cursor.execute(MAINTENANCE_QUERY)
        maintenance = {}
        for row in rows_as_dicts(cursor):
            key = normalize_key(row.get("Serial_MAC"))
            if key and key not in maintenance:
                maintenance[key] = row
        return maintenance

    @staticmethod
    def _load_cams(conn, limit):
        cursor = conn.cursor()
        query = CAMS_QUERY
        if limit:
            query = query.replace("SELECT [ID]", f"SELECT TOP ({limit}) [ID]", 1)
        cursor.execute(query)
        return rows_as_dicts(cursor)

    def _get_maintenance_ip(self, row, cams_extra_map):
        extra = get_extra(row, cams_extra_map)
        raw = extra.get("Cam_MaintenanceModem_IP") or row.get("Cam_MaintenanceModem_IP")
        ip = clean_ip(raw)
        if clean_str(raw) and ip is None:
            self.invalid_ips.append((row.get("ID"), clean_str(raw)))
        return ip

    def _get_public_ip(self, row):
        """Public IP from MOCA moca_ipaddressfibre."""
        moca = self.moca_map.get(str(row.get("ID"))) or {}
        raw = moca.get("public_ip")

        ip = clean_ip(raw)
        if clean_str(raw) and ip is None:
            self.invalid_public_ips.append((row.get("ID"), clean_str(raw)))
        return ip

    def _get_moca_camera_type(self, row):
        """CameraType for this legacy row from the MOCA data, or None."""
        moca = self.moca_map.get(str(row.get("ID"))) or {}
        return get_or_create_camera_type(moca.get("camera_type"))

    def _import_row(
        self,
        row,
        region_map,
        road_map,
        business_area_map,
        maintenance_map,
        cams_extra_map,
        camera_cache,
        dry_run,
    ):
        """
        Returns (new_camera, new_view) booleans.

        - First row at a location: creates the Camera and its first (default) view.
        - Later rows at the same location: only add a CameraView to that Camera.
        - Rows already imported (re-runs): no new view, but the camera's empty
        contractor / power source / camera type fields are backfilled.
        """
        legacy_id = row.get("ID")

        # Re-run safety: skip legacy rows that were already imported.
        if not dry_run and self._sync_already_imported(row, legacy_id, cams_extra_map):
            return False, False

        key = location_key(row)
        camera = self._find_existing_camera(key, camera_cache, dry_run)
        is_enabled = not bool(row.get("Cam_ControlDisappear"))
        new_camera = camera is None

        if new_camera:
            camera = self._build_camera(
                row, is_enabled, region_map, road_map, business_area_map,
                maintenance_map, cams_extra_map,
            )
            self._persist_new_camera(camera, dry_run)
        elif not dry_run:
            self._update_existing_camera(camera, row, is_enabled, cams_extra_map)

        if not dry_run:
            self._create_view(
                row, camera, legacy_id, is_enabled, new_camera,
                self._get_maintenance_ip(row, cams_extra_map),
                cams_extra_map,
            )

        # Populate the cache LAST, so a failed row (rolled back by the savepoint)
        # never leaves a stale, unsaved camera in the cache. In a dry run the
        # unsaved camera is cached so later rows at the same location count as
        # extra views rather than new cameras.
        if key:
            camera_cache[key] = camera
        return new_camera, True

    def _sync_already_imported(self, row, legacy_id, cams_extra_map):
        """If this legacy row was already imported, backfill extras and return True."""
        existing_view = (
            CameraView.objects.filter(drivebc_webcam_id=legacy_id)
            .select_related("camera")
            .first()
        )
        if existing_view is None:
            return False

        camera = existing_view.camera
        update_fields = self._backfill_extras(camera, row, cams_extra_map)
        if update_fields:
            camera.save(update_fields=update_fields)

        self._backfill_view_ip(existing_view, row, cams_extra_map)
        return True

    def _backfill_view_ip(self, view, row, cams_extra_map):
        # never overwrite an IP someone already set in RIDE
        if view.maintenance_ip_address is not None:
            return
        ip = self._get_maintenance_ip(row, cams_extra_map)
        if ip:
            view.maintenance_ip_address = ip
            view.save(update_fields=["maintenance_ip_address"])

    @staticmethod
    def _persist_new_camera(camera, dry_run):
        if dry_run:
            camera.full_clean(exclude=["mac_address"])  # sanity check without saving
        else:
            camera.save()

    def _update_existing_camera(self, camera, row, is_enabled, cams_extra_map):
        update_fields = []
        if is_enabled and not camera.visible:
            camera.visible = True  # visible if ANY of its views is enabled
            update_fields.append("visible")
        update_fields += self._backfill_extras(camera, row, cams_extra_map)
        if update_fields:
            camera.save(update_fields=update_fields)

    @staticmethod
    def _find_existing_camera(key, camera_cache, dry_run):
        if not key:
            return None

        camera = camera_cache.get(key)
        if camera is not None or dry_run:
            return camera

        # Re-run safety: reuse a camera already in the DB at this location.
        eps = 1e-6
        return Camera.objects.filter(
            locations_geo_latitude__range=(key[0] - eps, key[0] + eps),
            locations_geo_longitude__range=(key[1] - eps, key[1] + eps),
        ).first()

    @staticmethod
    def _get_region(row, region_map):
        region_id = row.get("Cam_LocationsRegion")
        if not region_id or region_id not in region_map:
            return None
        region, _ = Region.objects.get_or_create(
            name=clean_str(region_map[region_id].get("Name")) or f"Region {region_id}",
        )
        return region

    @staticmethod
    def _get_road(row, road_map):
        road_id = row.get("Cam_LocationsHighway")
        if not road_id or road_id not in road_map:
            return None

        road_row = road_map[road_id]
        hwy_number = clean_str(road_row.get("Hwy_Number"))
        # Highways_Live has one row per highway *section*; sections sharing the
        # same Hwy_Number collapse into a single Road.
        if hwy_number:
            road_name = f"Hwy {hwy_number}"
        else:
            road_name = clean_str(road_row.get("Description")) or f"Road {road_id}"

        road, _ = Road.objects.get_or_create(name=road_name, defaults={"code": road_name})
        return road

    @staticmethod
    def _get_business_area(row, business_area_map):
        area_id = row.get("Cam_LocationsBusiness_Area")
        if not area_id or area_id not in business_area_map:
            return None

        area_row = business_area_map[area_id]
        area_name = clean_str(area_row.get("Name")) or f"Business Area {area_id}"
        business_area, _ = BusinessArea.objects.get_or_create(
            name=area_name,
            defaults={"description": clean_str(area_row.get("Description"))},
        )
        return business_area

    @staticmethod
    def _get_road_contractor(row, cams_extra_map):
        """Road maintenance contractor from Cams.Cam_MaintenanceOwner."""
        extra = get_extra(row, cams_extra_map)
        return get_or_create_named(
            RoadMaintenanceContractor, extra.get("Cam_MaintenanceOwner")
        )

    @staticmethod
    def _get_electrical_contractor(row, cams_extra_map):
        """Electrical contractor from Cams.Cam_HydroTechnical_Contact."""
        extra = get_extra(row, cams_extra_map)
        return get_or_create_named(
            ElectricalContractor, extra.get("Cam_HydroTechnical_Contact")
        )

    @staticmethod
    def _get_power_source(row, cams_extra_map):
        """Power source: prefer Cams.Cam_HydroPower_Source, fall back to the
        copy on Cams_Live."""
        extra = get_extra(row, cams_extra_map)
        return get_or_create_named(
            PowerSource,
            extra.get("Cam_HydroPower_Source") or row.get("Cam_HydroPower_Source"),
        )

    @staticmethod
    def _resolve_contact_aliases(cams_extra_map, contacts_map):
        """
        Cams.Cam_HydroTechnical_Contact holds a Contacts.ID. Replace it in place
        with Contacts.Alias so the rest of the import sees a name. IDs that can't
        be resolved become "" (no contractor), rather than creating one named "12".
        Returns the number of unresolved IDs.
        """
        # Compare IDs as trimmed strings so 12 / "12" / "12 " all match.
        alias_by_id = {
            clean_str(contact_id): clean_str(contact.get("Alias"))
            for contact_id, contact in contacts_map.items()
        }

        unresolved = 0
        for extra in cams_extra_map.values():
            contact_id = clean_str(extra.get("Cam_HydroTechnical_Contact"))
            if not contact_id:
                extra["Cam_HydroTechnical_Contact"] = ""
                continue
            alias = alias_by_id.get(contact_id, "")
            if not alias:
                unresolved += 1
            extra["Cam_HydroTechnical_Contact"] = alias
        return unresolved


    @staticmethod
    def _resolve_contact_orgnizations(cams_extra_map, contacts_map):
        """
        Cams.Cam_HydroTechnical_Contact holds a Contacts.ID. Replace it in place
        with Contacts.Organization so the rest of the import sees a name. IDs that can't
        be resolved become "" (no contractor), rather than creating one named "12".
        Returns the number of unresolved IDs.
        """
        # Compare IDs as trimmed strings so 12 / "12" / "12 " all match.
        orgnization_by_id = {
            clean_str(contact_id): clean_str(contact.get("Organization"))
            for contact_id, contact in contacts_map.items()
        }

        unresolved = 0
        for extra in cams_extra_map.values():
            contact_id = clean_str(extra.get("Cam_HydroTechnical_Contact"))
            if not contact_id:
                extra["Cam_HydroTechnical_Contact"] = ""
                continue
            orgnization = orgnization_by_id.get(contact_id, "")
            if not orgnization:
                unresolved += 1
            extra["Cam_HydroTechnical_Contact"] = orgnization
        return unresolved

    # ------------------------------------------------------------------
    # _backfill_extras and its helpers
    # ------------------------------------------------------------------
    @staticmethod
    def _fill_fk_if_empty(camera, field_name, get_value):
        """
        Sets the FK `field_name` only if it is currently empty. `get_value` is a
        callable so the lookup (which may create a row) only runs when needed.
        Returns the list of changed field names ([] or [field_name]).
        """
        if getattr(camera, f"{field_name}_id") is not None:
            return []
        obj = get_value()
        if obj is None:
            return []
        setattr(camera, field_name, obj)
        return [field_name]

    @staticmethod
    def _fill_value_if_empty(camera, field_name, get_value):
        """Same as _fill_fk_if_empty, for plain (non-FK) fields."""
        if getattr(camera, field_name):
            return []
        value = get_value()
        if not value:
            return []
        setattr(camera, field_name, value)
        return [field_name]

    def _refresh_moca_fields(self, camera, row):
        """
        Fields where MOCA is authoritative: modem installed date and
        communication type are updated whenever MOCA has a different value.
        """
        update_fields = []

        modem_installed = self._get_modem_installed(row)
        if modem_installed is not None and camera.modem_installed != modem_installed:
            camera.modem_installed = modem_installed
            update_fields.append("modem_installed")

        comm_type = self._get_communication_type(row)
        if comm_type is not None and camera.communication_type_id != comm_type.pk:
            camera.communication_type = comm_type
            update_fields.append("communication_type")

        return update_fields

    def _backfill_extras(self, camera, row, cams_extra_map):
        """
        Fill in the camera's EMPTY road maintenance contractor, electrical
        contractor, power source, camera type, serial number, MAC address and
        the Cams-sourced make / communication device / service provider (never
        overwrites existing values). The modem installed date and communication
        type are the exception: MOCA values replace stored ones when they differ.
        Mutates `camera` and returns the list of changed field names; the
        caller is responsible for saving them.
        """
        extra = get_extra(row, cams_extra_map)
        update_fields = []

        fk_fillers = [
            ("road_maintenance_contractor",
             lambda: self._get_road_contractor(row, cams_extra_map)),
            ("electrical_contractor",
             lambda: self._get_electrical_contractor(row, cams_extra_map)),
            ("power_source",
             lambda: self._get_power_source(row, cams_extra_map)),
            ("camera_type",
             lambda: self._get_moca_camera_type(row)),
        ]
        for field_name, get_value in fk_fillers:
            update_fields += self._fill_fk_if_empty(camera, field_name, get_value)

        update_fields += self._fill_value_if_empty(
            camera, "serial_number", lambda: self._get_serial(row))
        update_fields += self._fill_value_if_empty(
            camera, "mac_address", lambda: self._get_mac_address(row))
        update_fields += self._refresh_moca_fields(camera, row)

        cams_backed_refs = [
            ("camera_make", CameraMake, "Cam_MaintenanceCamera_Make"),
            ("communication_device", CommunicationDevice, "Cam_MaintenanceComm_Device"),
            ("service_provider", ServiceProvider, "Cam_MaintenanceService_Provider"),
        ]
        for field_name, model, column in cams_backed_refs:
            update_fields += self._fill_fk_if_empty(
                camera,
                field_name,
                lambda m=model, c=column: get_or_create_named(m, extra.get(c)),
            )

        return update_fields

    def _get_maintenance_refs(self, row, maintenance_map, cams_extra_map):
        """
        Make, communication type/device and service provider now come from the
        `Cams` table (Cams.Cam_Maintenance*). Only the antenna still uses
        Cam_Maintenance (matched by serial/MAC), falling back to the copy on
        Cams_Live.
        """
        extra = get_extra(row, cams_extra_map)
        maintenance = maintenance_map.get(normalize_key(row.get("Cam_MaintenanceSN"))) or {}

        return {
            "communication_type": self._get_communication_type(row),
            "communication_device": get_or_create_named(
                CommunicationDevice, extra.get("Cam_MaintenanceComm_Device")),
            "antenna": get_or_create_named(
                Antenna,
                maintenance.get("Antenna") or row.get("Cam_MaintenanceAntennae")),
            "service_provider": get_or_create_named(
                ServiceProvider, extra.get("Cam_MaintenanceService_Provider")),
            "camera_make": get_or_create_named(
                # CameraMake, extra.get("Cam_MaintenanceCamera_Make")),
                CameraMake, self._get_camera_make(row)),
            "road_maintenance_contractor": self._get_road_contractor(row, cams_extra_map),
            "electrical_contractor": self._get_electrical_contractor(row, cams_extra_map),
        }

    def _get_mac_address(self, row):
        """MAC address from MOCA moca_macaddress."""
        moca = self.moca_map.get(str(row.get("ID"))) or {}
        raw = clean_str(moca.get("mac_address"))

        if not raw:
            return ""

        mac = normalize_mac(raw)
        if mac is None:
            self.invalid_macs.append((row.get("ID"), raw))
            return ""

        return mac

    def _get_serial(self, row):
        """Serial number from MOCA moca_serialnumber."""
        moca = self.moca_map.get(str(row.get("ID"))) or {}
        return clean_str(moca.get("serial_number"), 50)

    def _get_modem_installed(self, row):
        """Modem installed date from MOCA moca_installationdate."""
        moca = self.moca_map.get(str(row.get("ID"))) or {}
        return moca.get("modem_installed")

    def _get_camera_make(self, row):
        """Camera make from MOCA moca_brand + moca_model."""
        moca = self.moca_map.get(str(row.get("ID"))) or {}

        brand = clean_str(moca.get("brand") or "")
        model = clean_str(moca.get("model") or "")

        make = clean_str(f"{brand} {model}")

        return make

    def _get_communication_type(self, row):
        """CommunicationType for this legacy row from MOCA moca_communicationtechnology."""
        moca = self.moca_map.get(str(row.get("ID"))) or {}
        return get_or_create_named(CommunicationType, moca.get("communication_type"))

    def _build_camera(self, row, is_enabled, region_map, road_map,
                      business_area_map, maintenance_map, cams_extra_map):
        extra = get_extra(row, cams_extra_map)

        return Camera(
            title = clean_str(strip_cam_suffix(row.get("Cam_InternetName")), 255),
            description=clean_str(row.get("Cam_InternetCaption"), 255),
            visible=is_enabled,
            region=self._get_region(row, region_map),
            road=self._get_road(row, road_map),
            business_area=self._get_business_area(row, business_area_map),
            power_source=self._get_power_source(row, cams_extra_map),
            camera_type=self._get_moca_camera_type(row),
            **self._get_maintenance_refs(row, maintenance_map, cams_extra_map),
            camera_credit=clean_str(row.get("Cam_InternetCredit"), 255),
            camera_credit_url=clean_str(row.get("Cam_InternetWebsite_URL"), 500) or None,
            locations_geo_latitude=to_float_or_none(row.get("Cam_LocationsGeo_Latitude")),
            locations_geo_longitude=to_float_or_none(row.get("Cam_LocationsGeo_Longitude")),
            locations_elevation=to_float_or_none(row.get("Cam_LocationsElevation")),
            weather_station=clean_str(row.get("Cam_LocationsWeather_Station"), 255),
            mac_address=self._get_mac_address(row),
            admin_user=clean_str(row.get("Cam_InternetOn_Demand_Username"), 20),
            admin_password=clean_str(row.get("Cam_InternetOn_Demand_Password"), 20),
            serial_number=self._get_serial(row),
            phone_number=clean_str(row.get("Cam_MaintenanceModem_Phone"), 50),
            baud_rate=row.get("Cam_MaintenanceBaud_Rate") or 0,
            connection_ip_address=self._get_public_ip(row),
            camera_installed=get_camera_activated(row, cams_extra_map),
            modem_installed=self._get_modem_installed(row),
            on_demand=bool(extra.get("Cam_MaintenanceIs_On_Demand")),
            update_frequency=extra.get("Cam_MaintenanceUploads_Every") or 0,
            display_order=row.get("seq") or 0,
            image_watermark=clean_str(row.get("Cam_InternetDBC_Mark")),
        )

    def _create_view(self,row, camera, legacy_id, is_enabled, new_camera, maintenance_ip, cams_extra_map):
        has_views = (not new_camera) and CameraView.objects.filter(camera=camera).exists()

        CameraView.objects.create(
            camera=camera,
            name=clean_str(row.get("Cam_InternetName"), 255),
            description=clean_str(row.get("Cam_InternetCaption"), 255),
            orientation=normalize_orientation(row.get("Cam_LocationsOrientation")),
            image_url=f"https://www.drivebc.ca/images/{legacy_id}.jpg",
            disabled_short_description=clean_str(row.get("Cam_ControlShort_Message"), 255),
            disabled_long_description=clean_str(row.get("Cam_ControlLong_Message")),
            is_on=is_enabled,
            is_default=not has_views,  # only the first view is the default
            drivebc_webcam_id=legacy_id,
            maintenance_ip_address=maintenance_ip,
            internet_comments = clean_str(row.get("Cam_InternetComments")),
            locations_segment = clean_str(row.get("Cam_LocationsSegment"), 255),
            locations_lrs_node = clean_str(row.get("Cam_LocationsLRS_Node"), 255),
            locations_highway_section = clean_str(row.get("Cam_LocationsHighway_Section"), 255),
            controldisappear = bool(row.get("Cam_ControlDisappear")),
            isnew = bool(row.get("isNew")),
            activated=get_camera_activated(row, cams_extra_map),
        )

    def _create_placeholder_views(self):
        """
        For every camera that has legacy-imported views, add an empty view
        (blank image_url) for each of the 8 orientations it doesn't have yet.
        Safe to re-run: only missing orientations are created.
        """
        camera_ids = list(
            CameraView.objects.filter(drivebc_webcam_id__isnull=False)
            .values_list("camera_id", flat=True)
            .distinct()
        )

        existing = defaultdict(set)
        for camera_id, orientation in CameraView.objects.filter(
            camera_id__in=camera_ids
        ).values_list("camera_id", "orientation"):
            existing[camera_id].add(normalize_orientation(orientation))

        placeholders = [
            CameraView(
                camera_id=camera_id,
                orientation=code,
                image_url="",
                is_on=False,
                is_default=False,
                disabled_short_description="",
                disabled_long_description="",
                drivebc_webcam_id=None,
                maintenance_ip_address=None,
            )
            for camera_id in camera_ids
            for code in ORIENTATION_CODES
            if code not in existing[camera_id]
        ]
        CameraView.objects.bulk_create(placeholders, batch_size=500)
        return len(placeholders)
