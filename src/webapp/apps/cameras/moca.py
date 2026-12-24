"""
Shared MOCA (Microsoft Dataverse) access + small cleaning helpers.

Used by:
    - management command `import_legacy_cameras` (initial load)
    - huey task `sync_moca_camera_data` in tasks.py (every 24 hours)

Required environment variables:
    AZURE_TENANT_ID, AZURE_CLIENT_ID, AZURE_CLIENT_SECRET
    DATAVERSE_URL   (e.g. https://moca-dev.crm3.dynamics.com)
"""

import ipaddress
import json
import os
import re

import requests
from django.utils import timezone
from django.utils.dateparse import parse_date, parse_datetime
from datetime import datetime

from apps.cameras.models import CameraType

# ---------------------------------------------------------------------------
# Cleaning helpers
# ---------------------------------------------------------------------------
MAC_HEX_RE = re.compile(r"^[0-9A-F]{12}$")


def clean_str(value, max_length=None):
    if value is None:
        return ""
    value = str(value).strip()
    if max_length:
        value = value[:max_length]
    return value


def to_int_or_none(value):
    try:
        return int(float(str(value).strip()))
    except (TypeError, ValueError):
        return None


def clean_ip(value):
    """Normalised IP string, or None if blank/invalid."""
    raw = clean_str(value)
    if not raw:
        return None
    if raw.count(":") == 1:                      # "1.2.3.4:21" -> "1.2.3.4"
        raw = raw.split(":")[0].strip()
    parts = raw.split(".")
    if len(parts) == 4 and all(p.isdigit() for p in parts):
        raw = ".".join(str(int(p)) for p in parts)   # "142.035.001.010" -> "142.35.1.10"
    try:
        return str(ipaddress.ip_address(raw))
    except ValueError:
        return None


def normalize_mac(value):
    """
    '00408C7DD476' / '00-40-8c-7d-d4-76' / '0040.8c7d.d476' -> '00:40:8C:7D:D4:76'.
    Returns None if the value isn't a valid 12-hex-digit MAC.
    """
    raw = re.sub(r"[\s:\-.]", "", clean_str(value)).upper()
    if not MAC_HEX_RE.match(raw):
        return None
    return ":".join(raw[i:i + 2] for i in range(0, 12, 2))


def parse_moca_datetime(value):
    """
    Parse an ISO-8601 date/datetime string from MOCA at 12:00 so a midnight-UTC
    date like '2026-11-18T00:00:00Z' doesn't shift to the previous day in local time.
    """
    raw = clean_str(value)
    if not raw:
        return None
    dt = parse_datetime(raw)
    if dt is not None:
        return timezone.make_aware(datetime(dt.year, dt.month, dt.day, 12, 0))
    d = parse_date(raw)
    if d is not None:
        return timezone.make_aware(datetime(d.year, d.month, d.day, 12, 0))
    return None

def get_or_create_camera_type(name):
    """
    CameraType with the given (MOCA) name, created if needed.
    New types are flagged is_ptz when the name contains "ptz". None for blank names.
    """
    name = clean_str(name, 255)
    if not name:
        return None
    obj, _ = CameraType.objects.get_or_create(
        name=name,
        defaults={"is_ptz": "ptz" in name.lower()},
    )
    return obj


# ---------------------------------------------------------------------------
# MOCA Dataverse Web API
# ---------------------------------------------------------------------------
MOCA_TIMEOUT = 30  # seconds

# MOCA column holding the legacy ProjectDevice camera ID (matches Cams_Live.ID).
# Values look like "DrBC#141" and are normalised to "141".
MOCA_LEGACY_ID_FIELD = "moca_projectdeviceid"

# MOCA column moca_controllertype that becomes CameraType.name.
MOCA_CAMERA_TYPE_FIELD = "moca_controllertype"

_FORMATTED_VALUE_SUFFIX = "@OData.Community.Display.V1.FormattedValue"


def _moca_env(name):
    value = os.environ.get(name, "").strip()
    if not value:
        raise RuntimeError(f"Missing required environment variable: {name}")
    return value


def _get_moca_access_token(dataverse_url, write=print):
    """OAuth 2.0 client-credentials token from Microsoft Entra ID."""
    tenant_id = _moca_env("AZURE_TENANT_ID")
    response = requests.post(
        f"https://login.microsoftonline.com/{tenant_id}/oauth2/v2.0/token",
        data={
            "client_id": _moca_env("AZURE_CLIENT_ID"),
            "client_secret": _moca_env("AZURE_CLIENT_SECRET"),
            "scope": f"{dataverse_url}/.default",
            "grant_type": "client_credentials",
        },
        timeout=MOCA_TIMEOUT,
    )
    response.raise_for_status()
    token_data = response.json()
    write(f"MOCA access token acquired, expires in {token_data.get('expires_in')} seconds")
    return token_data["access_token"]


# MOCA ids look like "DrBC#141". Tolerates case and stray spaces.
_MOCA_DRBC_ID_RE = re.compile(r"^DrBC\s*#\s*(\d+)$", re.IGNORECASE)


def _normalize_legacy_id(value):
    """'DrBC#141' -> '141'. Plain numbers also accepted; anything else -> None."""
    raw = clean_str(value)
    if not raw:
        return None

    match = _MOCA_DRBC_ID_RE.match(raw)
    if match:
        return str(int(match.group(1)))

    number = to_int_or_none(raw)
    return str(number) if number is not None else None


MOCA_CAMERA_FIELDS = [
    "moca_name", "moca_controllertype", "moca_encoder", "moca_serialnumber",
    "moca_roadway", "moca_macaddress", "moca_ipaddressfibre", "statecode",
    "moca_location", "moca_projectdeviceid", "moca_direction",
    "moca_communicationtechnology", "moca_latitude", "moca_tagslist",
    "moca_model", "moca_cameraid", "moca_pmpid", "moca_brand", "moca_firmware",
    "moca_orientation", "moca_capabilities", "moca_drivebcid", "moca_longitude",
    "moca_additionalinformation",
]

MOCA_CONNECTED_DEVICE_NAV = "moca_connecteddevice_poly_moca_camera"
MOCA_CONNECTED_DEVICE_FIELDS = [
    "moca_connecteddeviceid", "_moca_modem_value", "moca_privateipaddress",
    "moca_externalport", "moca_installationdate", "moca_internalport",
]
MOCA_MODEM_NAV = "moca_Modem"
MOCA_MODEM_FIELDS = ["statecode", "moca_ipaddress", "moca_modemid", "moca_serialnumber"]


def build_moca_cameras_url(dataverse_url):
    """Full request URL for moca_cameras with connected devices + modems expanded."""
    camera_fields = list(MOCA_CAMERA_FIELDS)
    for required in (MOCA_LEGACY_ID_FIELD, MOCA_CAMERA_TYPE_FIELD):
        if required not in camera_fields:
            camera_fields.append(required)

    modem_expand = f"{MOCA_MODEM_NAV}($select={','.join(MOCA_MODEM_FIELDS)})"
    device_expand = (
        f"{MOCA_CONNECTED_DEVICE_NAV}("
        f"$select={','.join(MOCA_CONNECTED_DEVICE_FIELDS)};"
        f"$expand={modem_expand})"
    )
    return (
        f"{dataverse_url}/api/data/v9.2/moca_cameras"
        f"?$select={','.join(camera_fields)}"
        f"&$expand={device_expand}"
    )


def _build_moca_headers(dataverse_url, write=print):
    """Build authenticated headers for Dataverse requests."""
    access_token = _get_moca_access_token(dataverse_url, write=write)
    return {
        "Authorization": f"Bearer {access_token}",
        "Accept": "application/json",
        "OData-MaxVersion": "4.0",
        "OData-Version": "4.0",
        "Prefer": 'odata.include-annotations="OData.Community.Display.V1.FormattedValue"',
    }


def _fetch_moca_page(url, headers):
    """Fetch one Dataverse page and return its decoded JSON payload."""
    response = requests.get(url, headers=headers, timeout=MOCA_TIMEOUT)
    if not response.ok:
        raise RuntimeError(
            f"MOCA request failed ({response.status_code}): {response.text[:1000]}"
        )
    return response.json()


def _log_raw_page(payload, page, items, write):
    """Write a raw page response when diagnostic output is enabled."""
    write(f"===== MOCA raw response, page {page} ({len(items)} records) =====")
    write(json.dumps(payload, indent=2, ensure_ascii=False, default=str))


def _get_formatted_value(item, field_name):
    """Return a Dataverse formatted value, falling back to the raw field."""
    return (
        item.get(field_name + _FORMATTED_VALUE_SUFFIX)
        or item.get(field_name)
    )


def _get_modem_details(camera):
    """Extract the first available modem IP, serial number and install date."""
    modem_ip = None
    modem_installed = None
    modem_serial = ""

    for device in camera.get(MOCA_CONNECTED_DEVICE_NAV) or []:
        modem = device.get(MOCA_MODEM_NAV) or {}

        if modem_ip is None:
            modem_ip = clean_ip(modem.get("moca_ipaddress"))

        if not modem_serial:
            modem_serial = clean_str(modem.get("moca_serialnumber"), 50)

        if modem_installed is None:
            modem_installed = parse_moca_datetime(
                device.get("moca_installationdate")
            )

        if modem_ip and modem_installed:
            break

    return modem_ip, modem_installed, modem_serial


def _map_moca_camera(camera):
    """Map one MOCA camera record to the application's camera data shape."""
    camera_type = _get_formatted_value(camera, MOCA_CAMERA_TYPE_FIELD)
    comm_type = _get_formatted_value(
        camera, "moca_communicationtechnology"
    )
    modem_ip, modem_installed, modem_serial = _get_modem_details(camera)

    return {
        "camera_type": clean_str(camera_type, 255),
        "communication_type": clean_str(comm_type, 255),
        "mac_address": clean_str(camera.get("moca_macaddress")),
        "public_ip": modem_ip,
        "modem_installed": modem_installed,
        "serial_number": modem_serial,
        "brand": clean_str(camera.get("moca_brand")),
        "model": clean_str(camera.get("moca_model")),
    }


def _add_moca_camera(camera, result):
    """Add a camera unless its legacy ID is missing or has already been seen."""
    legacy_id = _normalize_legacy_id(camera.get(MOCA_LEGACY_ID_FIELD))
    if legacy_id is None or legacy_id in result:
        return

    result[legacy_id] = _map_moca_camera(camera)


def _log_moca_summary(result, total_raw, page_count, write):
    """Write a summary of the MOCA records fetched and mapped."""
    write(
        f"===== MOCA mapped result: {len(result)} unique legacy IDs "
        f"from {total_raw} raw records over {page_count} page(s) ====="
    )
    write(json.dumps(result, indent=2, ensure_ascii=False, sort_keys=True))


def fetch_moca_cameras(print_raw=False, write=print):
    """
    Returns {legacy_id_as_str: {camera_type, mac_address, public_ip,
    serial_number, brand, model}} from the MOCA `moca_cameras` table, keyed by
    the normalised moca_projectdeviceid ("DrBC#141" -> "141").

    Follows @odata.nextLink so every page is read. If several MOCA cameras share
    the same ID, the first one wins. Raises on HTTP / auth / config errors.
    """
    dataverse_url = _moca_env("DATAVERSE_URL").rstrip("/")
    headers = _build_moca_headers(dataverse_url, write=write)
    url = build_moca_cameras_url(dataverse_url)

    if print_raw:
        write(f"MOCA request URL: {url}")

    result = {}
    page_count = 0
    total_raw = 0

    while url:
        payload = _fetch_moca_page(url, headers)
        page_count += 1
        items = payload.get("value", [])
        total_raw += len(items)

        if print_raw:
            _log_raw_page(payload, page_count, items, write)

        for camera in items:
            _add_moca_camera(camera, result)

        url = payload.get("@odata.nextLink")

    if print_raw:
        _log_moca_summary(result, total_raw, page_count, write)

    return result
