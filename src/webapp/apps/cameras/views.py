from django.shortcuts import render
from rest_framework import viewsets, permissions
from apps.cameras.permissions import HasServiceToken
from .models import Camera, CameraView, Region, CameraType, CameraMake, Road, RoadMaintenanceContractor, BusinessArea, ElectricalContractor, ConnectionType, ConnectionProtocol, CommunicationType, PowerSource, CommunicationDevice, Antenna, ServiceProvider, CameraNote, CameraLog, CameraHistory, ServiceRequestCcs, CameraDefaultMessaging
from .serializers import CameraSerializer, CameraViewSerializer, RegionSerializer, RoadSerializer, RoadMaintenanceContractorSerializer, BusinessAreaSerializer, ElectricalContractorSerializer, CameraTypeSerializer, CameraMakeSerializer, ConnectionTypeSerializer, ConnectionProtocolSerializer, CommunicationTypeSerializer, PowerSourceSerializer, CommunicationDeviceSerializer, AntennaeSerializer, ServiceProviderSerializer, CameraNoteSerializer, CameraLogSerializer, CameraHistorySerializer, ServiceRequestCcsSerializer, CameraDefaultMessagingSerializer, CamerasOrderSerializer, CameraOrderReadSerializer
from django.db import transaction
from rest_framework import status, viewsets
from rest_framework.decorators import action
from rest_framework.response import Response
from .helper import create_camera_history
import requests
from django.http import HttpResponse, HttpResponseNotFound
from apps.users.permissions import IsCameraRole, IsCameraAdmin
import csv
from django.http import HttpResponse
from rest_framework.decorators import action
from django.utils import timezone
from django.core.mail import EmailMessage
from django.conf import settings
from .models import CameraReportSettings
from .serializers import CameraReportSettingsSerializer
import logging
from rest_framework.exceptions import PermissionDenied
from rest_framework.permissions import IsAuthenticated, BasePermission, SAFE_METHODS
import traceback
import re
from datetime import datetime
from urllib.parse import quote
import requests
from django.http import HttpResponse, HttpResponseBadRequest, HttpResponseNotFound
from django.db.models import Prefetch
from django.core.cache import cache
from rest_framework import mixins, viewsets
from .utils import generate_secure_password
from .email import notify_operations_new_password
from django.shortcuts import get_object_or_404


logger = logging.getLogger(__name__)

ID_RE = re.compile(r"\d+", re.ASCII)
TIMESTAMP_RE = re.compile(r"\d{14}", re.ASCII)
CACHE_BUST_RE = re.compile(r"\d{1,20}", re.ASCII)

# 1. Define the full mapping of frontend field IDs -> (Header Title, Value Extractor)
EXPORT_FIELD_MAP = {
        'location_description': ('Description', lambda c: c.description),
        'business_area': ('Business Area', lambda c: c.business_area.name if getattr(c, 'business_area', None) else ''),
        'region': ('Region', lambda c: c.region.name if c.region else ''),
        'road': ('Road', lambda c: c.road.name if c.road else ''),
        'elevation': ('Elevation', lambda c: getattr(c, 'locations_elevation', '')),
        'latitude': ('Latitude', lambda c: c.locations_geo_latitude),
        'longitude': ('Longitude', lambda c: c.locations_geo_longitude),
        'image_watermark': ('Image Watermark', lambda c: getattr(c, 'image_watermark', '')),
        'camera_credit': ('Camera Credit', lambda c: getattr(c, 'camera_credit', '')),
        'camera_url': ('Camera URL', lambda c: getattr(c, 'camera_url', '')),
        'notes': ('Notes', lambda c: getattr(c, 'notes', '')),
        'camera_views': (
            'Camera Views',
            lambda c: '; '.join(str(v.orientation) for v in c.views.all() if v.orientation),
        ),
        'view_descriptions': (
            'View Descriptions',
            lambda c: '; '.join(v.description for v in c.views.all() if v.description),
        ),      
        'camera_type': ('Camera Type', lambda c: c.camera_type.name if c.camera_type else ''),
        'camera_make': ('Camera Make', lambda c: c.camera_make.name if c.camera_make else ''),
        'installed_date': ('Installed Date', lambda c: getattr(c, 'camera_installed', '')),
        'last_inspected': ('Last Inspected', lambda c: getattr(c, 'camera_last_inspected', '')),
        'closeby_weather_stations': ('Close-by Weather Stations', lambda c: getattr(c, 'weather_station', '')),
    }

def _is_valid_id(value) -> bool:
    return bool(value) and ID_RE.fullmatch(str(value)) is not None


def _is_valid_timestamp(value) -> bool:
    if not value or not TIMESTAMP_RE.fullmatch(value):
        return False
    try:
        datetime.strptime(value, "%Y%m%d%H%M%S")  # rejects 20261399999999
    except ValueError:
        return False
    return True

class IsNoteAuthorOrCameraAdmin(BasePermission):
    """Anyone with access can read; only the author (or a camera admin) can modify."""
    message = "You can only modify your own notes."

    def has_object_permission(self, request, view, obj):
        if request.method in SAFE_METHODS:
            return True
        if obj.author_id == request.user.id:
            return True
        return IsCameraAdmin().has_permission(request, view)


class RoleReadAdminWriteMixin:
    """Camera role can read; only camera admins can write."""

    def get_permissions(self):
        if self.request.method in permissions.SAFE_METHODS:
            return [IsCameraRole()]
        return [IsCameraAdmin()]

class BulkUpdateViewSet(RoleReadAdminWriteMixin, viewsets.ReadOnlyModelViewSet):

    model = None
    # Extra model fields (beyond name/display_order) accepted by bulk-update.
    extra_fields = []

    def _extract_extra(self, item):
        """Pick the extra fields present in the payload, with basic validation."""
        extra = {}
        for field_name in self.extra_fields:
            if field_name not in item:
                continue
            value = item[field_name]
            model_field = self.model._meta.get_field(field_name)
            if model_field.get_internal_type() == "BooleanField" and not isinstance(value, bool):
                raise ValueError(f"{field_name} must be true or false.")
            extra[field_name] = value
        return extra

    @action(detail=False, methods=["put"], url_path="bulk-update")
    @transaction.atomic
    def bulk_update(self, request):
        items = request.data.get("items", [])

        if not isinstance(items, list):
            return Response(
                {"error": "items must be a list"},
                status=status.HTTP_400_BAD_REQUEST,
            )

        submitted_ids = set()

        for index, item in enumerate(items):
            obj, error = self._process_bulk_item(item, index)

            if error:
                return Response(
                    {"error": error},
                    status=status.HTTP_400_BAD_REQUEST,
                )

            submitted_ids.add(obj.id)

        self._deactivate_missing_items(submitted_ids)

        queryset = self.model.objects.filter(is_active=True).order_by(
            "display_order", "id"
        )
        serializer = self.get_serializer(queryset, many=True)

        return Response(serializer.data)

    def _process_bulk_item(self, item, index):
        item_id = item.get("id")
        name = (item.get("name") or "").strip()

        if not name:
            return None, "Name cannot be empty."

        try:
            extra = self._extract_extra(item)
        except ValueError:
            return None, "Invalid item data. Please check the submitted values."

        display_order = item.get("display_order", index)

        if item_id:
            return self._update_existing_item(
                item_id, name, display_order, extra
            )

        return self._create_or_restore_item(
            name, display_order, extra
        )


    def _update_existing_item(self, item_id, name, display_order, extra):
        try:
            obj = self.model.objects.get(id=item_id, is_active=True)
        except self.model.DoesNotExist:
            return None, f"{self.model.__name__} {item_id} does not exist."

        obj.name = name
        obj.display_order = display_order

        for field_name, value in extra.items():
            setattr(obj, field_name, value)

        obj.save()

        return obj, None


    def _create_or_restore_item(self, name, display_order, extra):
        obj = self.model.objects.filter(name=name).first()

        if obj:
            obj.display_order = display_order
            obj.is_active = True

            for field_name, value in extra.items():
                setattr(obj, field_name, value)

            obj.save()
            return obj, None

        obj = self.model.objects.create(
            name=name,
            display_order=display_order,
            is_active=True,
            **extra,
        )

        return obj, None


    def _deactivate_missing_items(self, submitted_ids):
        self.model.objects.filter(is_active=True).exclude(
            id__in=submitted_ids
        ).update(is_active=False)

DRIVEBC_WEBCAMS_URL = "https://www.drivebc.ca/api/webcams/"

def _get_drivebc_webcams():
    """Fetch the full DriveBC webcam list, cached briefly to avoid hammering DriveBC."""
    data = cache.get("drivebc_webcams")
    if data is None:
        resp = requests.get(DRIVEBC_WEBCAMS_URL, timeout=(3, 10))
        resp.raise_for_status()
        data = resp.json()
        cache.set("drivebc_webcams", data, 30)
    return data


class CameraViewSet(viewsets.ModelViewSet):
    permission_classes = [IsCameraRole]
    queryset = Camera.objects.all()
    serializer_class = CameraSerializer

    # Fields tracked for camera-level change history, and the label used
    # for each in the history entry.
    _TRACKED_CAMERA_FIELDS = {
        "title": "title",
        "description": "description",
    }

    # Fields tracked for camera-view-level change history.
    _TRACKED_VIEW_FIELDS = (
        "is_on",
        "disabled_reason",
        "disabled_short_description",
        "disabled_long_description",
    )

    def get_queryset(self):
        queryset = super().get_queryset()
        if self.action != 'list':
            return queryset

        # Load everything CameraSerializer nests, instead of querying per camera
        return queryset.select_related(
            'road', 'region', 'business_area', 'camera_type', 'camera_make',
            'road_maintenance_contractor', 'electrical_contractor',
            'connection_type', 'connection_protocol', 'communication_type',
            'communication_device', 'antenna', 'service_provider', 'power_source',
        ).prefetch_related('views')

    def get_permissions(self):
        if self.action in (
            'create', 'destroy', 'export', 'service_request', 'clone',
            'generate_admin_password', 'generate_image_user_password',
        ):
            return [IsCameraAdmin()]
        return [permission() for permission in self.permission_classes]

    @transaction.atomic
    def perform_create(self, serializer):
        camera = serializer.save()

        create_camera_history(
            camera=camera,
            user=self.request.user,
            action_type="create",
            category="Camera",
            description="Created camera",
        )

    @staticmethod
    def _diff_camera_fields(old_values, camera):
        """Compares the tracked camera-level fields before/after a save
        and returns a changes dict for whichever ones differ."""
        changes = {}

        for field in CameraViewSet._TRACKED_CAMERA_FIELDS:
            old_val = old_values[field]
            new_val = getattr(camera, field)
            if old_val != new_val:
                changes[field] = {"old": old_val, "new": new_val}

        return changes

    @staticmethod
    def _diff_view_fields(old, view):
        """Compares the tracked fields on a single CameraView before/after
        a save and returns a changes dict for whichever ones differ."""
        view_changes = {}

        for field in CameraViewSet._TRACKED_VIEW_FIELDS:
            old_val = old[field]
            new_val = getattr(view, field)
            if old_val != new_val:
                view_changes[field] = {"old": old_val, "new": new_val}

        return view_changes

    def _record_view_change_history(self, camera, view, view_changes):
        """Writes a single camera-view history entry, if there's anything
        to report for it."""
        if not view_changes:
            return

        action_type = "enabled" if view.is_on else "disabled"
        orientation_label = view.orientation.capitalize() if view.orientation else "Unknown"

        create_camera_history(
            camera=camera,
            user=self.request.user,
            action_type=action_type,
            category="Camera View",
            description=f"{action_type.capitalize()} {orientation_label} view",
            changes=view_changes,
        )

    def _only_toggles_views(self, camera, data):
        """True if the update only turns this camera's existing views on or off."""
        allowed = {"id", *self._TRACKED_VIEW_FIELDS}
        view_ids = {view.id for view in camera.views.all()}
        return set(data) <= {"views"} and all(
            set(view) <= allowed and view.get("id") in view_ids
            for view in data.get("views", [])
        )

    @transaction.atomic
    def perform_update(self, serializer):
        camera = self.get_object()

        if not (
            IsCameraAdmin().has_permission(self.request, self)
            or self._only_toggles_views(camera, serializer.validated_data)
        ):
            raise PermissionDenied("Only camera admins can change camera settings.")

        # Capture Camera values BEFORE saving
        old_values = {field: getattr(camera, field) for field in self._TRACKED_CAMERA_FIELDS}

        # Capture CameraView values BEFORE saving, keyed by id
        old_views = {
            v.id: {field: getattr(v, field) for field in self._TRACKED_VIEW_FIELDS}
            for v in camera.views.all()
        }

        camera = serializer.save()

        # --- Camera-level diff ---
        changes = self._diff_camera_fields(old_values, camera)

        if changes:
            create_camera_history(
                camera=camera,
                user=self.request.user,
                action_type="update",
                category="Camera",
                description="Updated camera information",
                changes=changes,
            )

        # --- CameraView-level diff ---
        for view in camera.views.all():
            old = old_views.get(view.id)
            if old is None:
                continue  # newly created view in this same PATCH — not a toggle event

            view_changes = self._diff_view_fields(old, view)
            self._record_view_change_history(camera, view, view_changes)

    @action(detail=True, methods=["get"], url_path="image-proxy")
    def image_proxy(self, request, pk=None):
        webcam_id = request.query_params.get("webcam_id") or pk
        if not _is_valid_id(webcam_id):
            return HttpResponseBadRequest("Invalid webcam id.")
        t = request.query_params.get("t", "")
        url = f"https://www.drivebc.ca/images/{webcam_id}.jpg"

        try:
            resp = requests.get(url, params={"t": t}, timeout=5)
        except requests.RequestException:
            return HttpResponseNotFound()

        if resp.status_code != 200:
            return HttpResponseNotFound()

        return HttpResponse(resp.content, content_type=resp.headers.get("Content-Type", "image/jpeg"))


    def _get_active_keys(self, request):
        """Return requested export keys, falling back to all fields."""
        fields_param = request.query_params.get('fields', '')
        requested_keys = [
            f for f in (s.strip() for s in fields_param.split(','))
            if f in EXPORT_FIELD_MAP
        ]
        return requested_keys or list(EXPORT_FIELD_MAP.keys())

    @staticmethod
    def _camera_url(camera):
        views = list(camera.views.all())
        webcam_id = views[0].drivebc_webcam_id if views else None
        return f"https://drivebc.ca/cameras/{webcam_id}" if webcam_id is not None else ''

    def _build_row(self, camera, active_keys):
        row = [camera.id, camera.title]
        for key in active_keys:
            if key == 'camera_url':
                row.append(self._camera_url(camera))
            else:
                row.append(EXPORT_FIELD_MAP[key][1](camera))
        return row

    @action(detail=False, methods=['get'], url_path='export')
    def export(self, request):
        response = HttpResponse(content_type='text/csv')
        response['Content-Disposition'] = (
            f'attachment; filename="camera-report-{timezone.now().date()}.csv"'
        )

        active_keys = self._get_active_keys(request)

        writer = csv.writer(response)
        writer.writerow(['ID', 'Title'] + [EXPORT_FIELD_MAP[k][0] for k in active_keys])

        cameras = Camera.objects.select_related(
            'road', 'region', 'business_area', 'camera_type', 'camera_make',
        ).prefetch_related(
            Prefetch(
                'views',
                queryset=CameraView.objects
                    .exclude(image_url__isnull=True)
                    .exclude(image_url='')
                    .order_by('id'),
            )
        )

        writer.writerows(self._build_row(camera, active_keys) for camera in cameras)
        return response

    @action(detail=True, methods=['post'], url_path='service-request')
    def service_request(self, request, pk=None):
        camera = self.get_object()

        to_emails = request.data.get('to', [])
        cc_emails = request.data.get('cc', [])
        subject = request.data.get('subject', '').strip()
        body = request.data.get('body', '').strip()

        if not to_emails:
            return Response(
                {'detail': 'At least one recipient is required.'},
                status=status.HTTP_400_BAD_REQUEST,
            )
        if not subject:
            return Response(
                {'detail': 'Subject is required.'},
                status=status.HTTP_400_BAD_REQUEST,
            )
        if not body:
            return Response(
                {'detail': 'Message body is required.'},
                status=status.HTTP_400_BAD_REQUEST,
            )

        email = EmailMessage(
            subject=subject,
            body=body,
            from_email=settings.DEFAULT_FROM_EMAIL,
            to=to_emails,
            cc=cc_emails,
        )

        try:
            email.send(fail_silently=False)
        except Exception:
            return Response(
                {'detail': 'Failed to send email.'},
                status=status.HTTP_502_BAD_GATEWAY,
            )

        create_camera_history(
            camera=camera,
            user=request.user,
            action_type='service_request',
            category='Camera',
            description=f'Service request sent: {subject}',
            changes={'to': to_emails, 'cc': cc_emails, 'subject': subject},
        )

        return Response({'detail': 'Service request sent.'}, status=status.HTTP_200_OK)

    # ---------------------------------------------------------
    # TIMELAPSE PROXY ACTIONS
    # ---------------------------------------------------------
    @action(detail=True, methods=["get"], url_path="timelapse")
    def timelapse_list(self, request, pk=None):
        camera = self.get_object()

        view_id = request.query_params.get("view")

        matching_view = None

        if view_id:
            matching_view = camera.views.filter(
                drivebc_webcam_id=view_id
            ).first()

        if not matching_view:
            matching_view = camera.views.first()

        if not matching_view or not matching_view.drivebc_webcam_id:
            return Response(
                {
                    "detail": (
                        "No valid DriveBC webcam ID found "
                        "for this view."
                    )
                },
                status=status.HTTP_400_BAD_REQUEST,
            )

        webcam_id = matching_view.drivebc_webcam_id
        api_key = getattr(settings, "DRIVEBC_TIMELAPSE_API_KEY", None)
        drivebc_timelapse_api_root = getattr(settings, "DRIVEBC_TIMELAPSE_API_ROOT", None)

        if not api_key:
            logger.error(
                "DriveBC API credentials are not configured."
            )

            return Response(
                {"detail": "External API credentials are not configured."},
                status=status.HTTP_500_INTERNAL_SERVER_ERROR,
            )

        target_url = f"{drivebc_timelapse_api_root}/{webcam_id}/timelapse/"

        headers = {
            "Accept": "application/json",
            "X-API-Key": api_key,
        }

        try:
            resp = requests.get(
                target_url,
                headers=headers,
                timeout=(3, 15),
            )

            if resp.status_code != 200:
                logger.warning(
                    "DriveBC timelapse API returned status %s "
                    "for webcam %s",
                    resp.status_code,
                    webcam_id,
                )

                return Response(
                    {
                        "detail": (
                            "The external timelapse service "
                            "returned an error."
                        ),
                        "upstream_status": resp.status_code,
                    },
                    status=status.HTTP_502_BAD_GATEWAY,
                )

            try:
                data = resp.json()
            except requests.exceptions.JSONDecodeError:
                logger.error(
                    "DriveBC returned invalid JSON for webcam %s",
                    webcam_id,
                )

                return Response(
                    {"detail": "Invalid response from external API."},
                    status=status.HTTP_502_BAD_GATEWAY,
                )

            return Response(
                data,
                status=status.HTTP_200_OK,
            )

        except requests.exceptions.Timeout:
            logger.warning(
                "DriveBC timelapse request timed out for webcam %s",
                webcam_id,
            )

            return Response(
                {"detail": "External timelapse service timed out."},
                status=status.HTTP_504_GATEWAY_TIMEOUT,
            )

        except requests.exceptions.RequestException:
            logger.exception(
                "DriveBC timelapse request failed for webcam %s",
                webcam_id,
            )

            return Response(
                {"detail": "Failed to reach external timelapse service."},
                status=status.HTTP_502_BAD_GATEWAY,
            )

    @action(detail=True, methods=["get"], url_path="timelapse-image")
    def timelapse_image(self, request, pk=None):
        camera = self.get_object()

        view_id = request.query_params.get("view")
        timestamp = request.query_params.get("timestamp")

        if not _is_valid_timestamp(timestamp):
            return Response(
                {"detail": "timestamp must be 14 digits in YYYYMMDDHHMMSS format."},
                status=status.HTTP_400_BAD_REQUEST,
            )

        # A non-numeric view id would otherwise raise ValueError in the ORM (500)
        if view_id and not _is_valid_id(view_id):
            return Response(
                {"detail": "view must be numeric."},
                status=status.HTTP_400_BAD_REQUEST,
            )
        matching_view = camera.views.filter(drivebc_webcam_id=view_id).first() if view_id else None
        if not matching_view:
            matching_view = camera.views.first()

        webcam_id = matching_view.drivebc_webcam_id if matching_view else None
        if not _is_valid_id(webcam_id):
            return Response(
                {"detail": "No valid DriveBC webcam ID found for this view."},
                status=status.HTTP_400_BAD_REQUEST,
            )

        api_key = getattr(settings, "DRIVEBC_TIMELAPSE_API_KEY", None)
        api_root = getattr(settings, "DRIVEBC_TIMELAPSE_API_ROOT", None)
        if not api_key or not api_root:
            logger.error("DriveBC timelapse API credentials/root are not configured.")
            return Response(
                {"detail": "External API is not configured."},
                status=status.HTTP_500_INTERNAL_SERVER_ERROR,
            )

        # quote() is defense in depth; the regex already guarantees safe characters
        target_url = (
            f"{api_root.rstrip('/')}/{quote(str(webcam_id), safe='')}"
            f"/timelapse/{quote(timestamp, safe='')}/"
        )

        headers = {
            "Accept": "image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8",
            "X-API-Key": api_key,
        }

        try:
            resp = requests.get(
                target_url,
                headers=headers,
                timeout=(3, 15),
                allow_redirects=False,  # see note below
            )

            if resp.status_code != 200:
                logger.warning(
                    "DriveBC timelapse image API returned status %s for webcam %s, timestamp %s",
                    resp.status_code, webcam_id, timestamp,
                )
                return Response(
                    {
                        "detail": "The external timelapse image service returned an error.",
                        "upstream_status": resp.status_code,
                    },
                    status=status.HTTP_502_BAD_GATEWAY,
                )

            content_type = resp.headers.get("Content-Type", "image/jpeg")
            if not content_type.lower().startswith("image/"):
                logger.warning("Unexpected upstream content type %r for webcam %s", content_type, webcam_id)
                return Response(
                    {"detail": "Unexpected response from timelapse service."},
                    status=status.HTTP_502_BAD_GATEWAY,
                )

            response = HttpResponse(resp.content, content_type=content_type)
            response["X-Content-Type-Options"] = "nosniff"
            return response

        except requests.exceptions.Timeout:
            logger.warning("DriveBC timelapse image request timed out for webcam %s, timestamp %s", webcam_id, timestamp)
            return Response(
                {"detail": "External timelapse image service timed out."},
                status=status.HTTP_504_GATEWAY_TIMEOUT,
            )

        except requests.exceptions.RequestException:
            logger.exception("DriveBC timelapse image request failed for webcam %s, timestamp %s", webcam_id, timestamp)
            return Response(
                {"detail": "Failed to fetch image frame."},
                status=status.HTTP_502_BAD_GATEWAY,
            )

    @action(detail=True, methods=['post'])
    @transaction.atomic
    def clone(self, request, pk=None):
        original = self.get_object()
        original_views = list(original.views.all())

        original.pk = None
        original.id = None
        original.title = f"{original.title} (Copy)"
        original.save()

        for view in original_views:
            view.pk = None
            view.id = None
            view.camera = original
            view.drivebc_webcam_id = None
            view.image_url = None
            view.save()

        create_camera_history(
            camera=original,
            user=request.user,
            action_type="create",
            category="Camera",
            description="Cloned camera location",
        )

        serializer = self.get_serializer(original)
        return Response(serializer.data, status=status.HTTP_201_CREATED)

    # GET /api/cameras/drivebc-webcam/  -> whole list
    @action(detail=False, methods=["get"], url_path="drivebc-webcam")
    def drivebc_webcam_list(self, request):
        try:
            return Response(_get_drivebc_webcams())
        except requests.RequestException:
            logger.warning("Failed to fetch DriveBC webcams")
            return Response(
                {"detail": "Failed to fetch DriveBC webcam data."},
                status=status.HTTP_502_BAD_GATEWAY,
            )

    # GET /api/cameras/<pk>/drivebc-webcam/?view=<webcam_id>  -> one webcam
    @action(detail=True, methods=["get"], url_path="drivebc-webcam")
    def drivebc_webcam(self, request, pk=None):
        webcam_id = request.query_params.get("view")
        if not webcam_id or not webcam_id.isdigit():
            return Response(
                {"detail": "A numeric 'view' (DriveBC webcam id) is required."},
                status=status.HTTP_400_BAD_REQUEST,
            )

        try:
            webcams = _get_drivebc_webcams()
        except requests.RequestException:
            logger.warning("Failed to fetch DriveBC webcams")
            return Response(
                {"detail": "Failed to fetch DriveBC webcam data."},
                status=status.HTTP_502_BAD_GATEWAY,
            )

        items = webcams if isinstance(webcams, list) else webcams.get("results", [])
        match = next((w for w in items if str(w.get("id")) == webcam_id), None)
        if match is None:
            return Response(
                {"detail": "Webcam not found."}, status=status.HTTP_404_NOT_FOUND
            )
        return Response(match)

    @action(
        detail=True,
        methods=['post'],
        url_path='generate-image-user-password(?:/(?P<username>.+))?'
    )
    def generate_image_user_password(self, request, pk=None, username=None):
        camera = self.get_object()

        # Check if a valid username was passed in the URL path, 
        # otherwise fall back to existing camera.image_user, otherwise generate one.
        if username and username.lower() not in ['none', 'null', '']:
            camera.image_user = username
        elif not camera.image_user:
            camera.image_user = f"image_user_{camera.id}"

        new_password = generate_secure_password()

        camera.image_user_password = new_password
        camera.save(update_fields=['image_user', 'image_user_password'])

        notification_sent = False

        try:
            notification_sent = bool(
                notify_operations_new_password(camera, new_password, is_admin_password=False)
            )
        except Exception:
            logger.exception(
                'Failed to send new image password notification for camera %s',
                camera.id,
            )

        return Response({
            'username': camera.image_user,
            'password': new_password,
            'has_password': True,
            'notification_sent': notification_sent,
        })


    @action(
        detail=True,
        methods=['post'],
        url_path='generate-admin-password(?:/(?P<username>.+))?',
        lookup_field='pk',
    )
    def generate_admin_password(self, request, pk=None, username=None):
        # 1. Fetch the camera object as usual using pk
        camera = self.get_object()

        # 2. Check if a valid username was passed in the URL path, 
        # otherwise fall back to existing camera.admin_user, otherwise generate one.
        if username and username.lower() not in ['None', 'null', '']:
            camera.admin_user = username
        elif not camera.admin_user:
            camera.admin_user = f"admin_user_{camera.id}"

        new_password = generate_secure_password()

        camera.admin_password = new_password
        camera.save(update_fields=['admin_user', 'admin_password'])

        notification_sent = False

        try:
            notification_sent = bool(
                notify_operations_new_password(camera, new_password, is_admin_password=True)
            )
        except Exception:
            logger.exception(
                'Failed to send new admin password notification for camera %s',
                camera.id,
            )

        return Response({
            'username': camera.admin_user,
            'password': new_password,
            'has_password': True,
            'notification_sent': notification_sent,
        })

class CameraHistoryViewSet(viewsets.ReadOnlyModelViewSet):
    serializer_class = CameraHistorySerializer
    permission_classes = [IsCameraRole]

    def get_queryset(self):
        return CameraHistory.objects.filter(
            camera_id=self.kwargs["camera_id"]
        ).select_related(
            "user"
        )

class RegionViewSet(BulkUpdateViewSet):
    model = Region
    queryset = Region.objects.filter(is_active=True)
    serializer_class = RegionSerializer

class CameraTypeViewSet(BulkUpdateViewSet):
    model = CameraType
    queryset = CameraType.objects.filter(is_active=True)
    serializer_class = CameraTypeSerializer
    extra_fields = ["is_ptz"]


class CameraMakeViewSet(BulkUpdateViewSet):
    model = CameraMake
    queryset = CameraMake.objects.filter(is_active=True)
    serializer_class = CameraMakeSerializer

class ConnectionTypeViewSet(BulkUpdateViewSet):
    model = ConnectionType
    queryset = ConnectionType.objects.filter(is_active=True)
    serializer_class = ConnectionTypeSerializer

class ConnectionProtocolViewSet(BulkUpdateViewSet):
    model = ConnectionProtocol
    queryset = ConnectionProtocol.objects.filter(is_active=True)
    serializer_class = ConnectionProtocolSerializer

class CommunicationTypeViewSet(BulkUpdateViewSet):
    model = CommunicationType
    queryset = CommunicationType.objects.filter(is_active=True)
    serializer_class = CommunicationTypeSerializer

class PowerSourceViewSet(BulkUpdateViewSet):
    model = PowerSource
    queryset = PowerSource.objects.filter(is_active=True)
    serializer_class = PowerSourceSerializer

class CommunicationDeviceViewSet(BulkUpdateViewSet):
    model = CommunicationDevice
    queryset = CommunicationDevice.objects.filter(is_active=True)
    serializer_class = CommunicationDeviceSerializer

class AntennaeViewSet(BulkUpdateViewSet):
    model = Antenna
    queryset = Antenna.objects.filter(is_active=True)
    serializer_class = AntennaeSerializer

class ServiceProviderViewSet(BulkUpdateViewSet):
    model = ServiceProvider
    queryset = ServiceProvider.objects.filter(is_active=True)
    serializer_class = ServiceProviderSerializer

class RoadViewSet(BulkUpdateViewSet):
    model = Road
    queryset = Road.objects.filter(is_active=True)
    serializer_class = RoadSerializer

class RoadMaintenanceContractorViewSet(BulkUpdateViewSet):
    model = RoadMaintenanceContractor
    queryset = RoadMaintenanceContractor.objects.all()
    serializer_class = RoadMaintenanceContractorSerializer

class BusinessAreaViewSet(BulkUpdateViewSet):
    model = BusinessArea
    queryset = BusinessArea.objects.filter(is_active=True)
    serializer_class = BusinessAreaSerializer

class ElectricalContractorViewSet(BulkUpdateViewSet):
    model = ElectricalContractor
    queryset = ElectricalContractor.objects.filter(is_active=True)
    serializer_class = ElectricalContractorSerializer

class CameraNoteViewSet(viewsets.ModelViewSet):
    serializer_class = CameraNoteSerializer
    permission_classes = [IsCameraRole, IsNoteAuthorOrCameraAdmin]

    def get_queryset(self):
        return CameraNote.objects.filter(camera_id=self.kwargs['camera_id']).select_related('author')

    def perform_create(self, serializer):
        camera = get_object_or_404(Camera, id=self.kwargs['camera_id'])
        serializer.save(camera=camera, author=self.request.user)

class CameraLogViewSet(viewsets.ReadOnlyModelViewSet):
    serializer_class = CameraLogSerializer
    permission_classes = [IsCameraRole]

    def get_queryset(self):
        return CameraLog.objects.filter(
            camera_id=self.kwargs["camera_id"]
        ).order_by("-timestamp")

class CameraReportSettingsViewSet(RoleReadAdminWriteMixin, viewsets.GenericViewSet):
    serializer_class = CameraReportSettingsSerializer

    @action(
        detail=False,
        methods=["get", "put", "patch"],
        url_path="fields",
    )
    def fields(self, request):
        instance, _ = CameraReportSettings.objects.get_or_create(
            pk=1,
            defaults={"selected_fields": []},
        )

        if request.method == "GET":
            serializer = self.get_serializer(instance)
            return Response(serializer.data)

        serializer = self.get_serializer(
            instance,
            data=request.data,
            partial=request.method == "PATCH",
        )
        serializer.is_valid(raise_exception=True)
        serializer.save()

        return Response(serializer.data)

class ServiceRequestCcsViewSet(RoleReadAdminWriteMixin, viewsets.GenericViewSet):
    serializer_class = ServiceRequestCcsSerializer

    def list(self, request, *args, **kwargs):
        instance, _ = ServiceRequestCcs.objects.get_or_create(
            pk=1,
            defaults={"service_request_ccs": []},
        )

        serializer = self.get_serializer(instance)
        return Response(serializer.data)

    def update(self, request, *args, **kwargs):
        instance, _ = ServiceRequestCcs.objects.get_or_create(
            pk=1,
            defaults={"service_request_ccs": []},
        )

        serializer = self.get_serializer(
            instance,
            data=request.data,
            partial=False,
        )
        serializer.is_valid(raise_exception=True)
        serializer.save()

        return Response(serializer.data)

    def partial_update(self, request, *args, **kwargs):
        instance, _ = ServiceRequestCcs.objects.get_or_create(
            pk=1,
            defaults={"service_request_ccs": []},
        )

        serializer = self.get_serializer(
            instance,
            data=request.data,
            partial=True,
        )
        serializer.is_valid(raise_exception=True)
        serializer.save()

        return Response(serializer.data)

class CameraDefaultMessagingViewSet(RoleReadAdminWriteMixin, viewsets.GenericViewSet):

    serializer_class = CameraDefaultMessagingSerializer

    
    def list(self, request):
        """GET /api/camera-default-messaging/"""
        instance = CameraDefaultMessaging.load()
        serializer = CameraDefaultMessagingSerializer(instance)
        return Response(serializer.data)

    def get_object(self):
        return CameraDefaultMessaging.load()

    def retrieve(self, request, *args, **kwargs):
        """GET /api/camera-default-messaging/1/"""
        serializer = self.get_serializer(self.get_object())
        return Response(serializer.data)

    def update(self, request, *args, **kwargs):
        """PUT /api/camera-default-messaging/1/"""
        instance = self.get_object()

        partial = kwargs.pop('partial', False)
        serializer = self.get_serializer(
            instance,
            data=request.data,
            partial=partial,
        )
        serializer.is_valid(raise_exception=True)
        serializer.save()

        return Response(serializer.data)

    def partial_update(self, request, *args, **kwargs):
        """PATCH /api/camera-default-messaging/1/"""
        kwargs['partial'] = True
        return self.update(request, *args, **kwargs)

class CamerasOrderViewSet(RoleReadAdminWriteMixin, viewsets.ViewSet):
    def list(self, request, *args, **kwargs):
        cameras = Camera.objects.select_related('region', 'road').order_by('display_order')
        return Response({
            'cameras': CameraOrderReadSerializer(cameras, many=True).data
        })
    
    def update(self, request, *args, **kwargs):
        serializer = CamerasOrderSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        
        with transaction.atomic():
            updated_cameras = serializer.save()
        
        return Response({
            'cameras': CameraOrderReadSerializer(updated_cameras, many=True).data
        })

    def partial_update(self, request, *args, **kwargs):
        return self.update(request, *args, **kwargs)

class ImageIngestionViewSet(mixins.ListModelMixin, viewsets.GenericViewSet):
    model = CameraView
    queryset = CameraView.objects.all()
    permission_classes = [IsCameraAdmin | HasServiceToken]
    serializer_class = CameraViewSerializer

    def list(self, request):
        rows = (CameraView.objects
                .filter(drivebc_webcam_id__isnull=False)
                .order_by('drivebc_webcam_id')
                .values('drivebc_webcam_id', 'camera__region__name', 'maintenance_ip_address'))
        data = [
            {'ID': r['drivebc_webcam_id'], 'Cam_LocationsRegion': (r['camera__region__name'] or '').replace(' ', ''), 'Cam_MaintenancePublic_IP': r['maintenance_ip_address']}
            for r in rows
        ]
        response = Response(data)
        response['Cache-Control'] = 'no-store'
        return response

class DriveBCViewSet(mixins.ListModelMixin, viewsets.GenericViewSet):
    model = CameraView
    queryset = CameraView.objects.all()
    permission_classes = [IsCameraAdmin | HasServiceToken]
    serializer_class = CameraViewSerializer

    def get_permissions(self):
        # Bypass RoleReadAdminWriteMixin: use this class's permission_classes as-is
        return [permission() for permission in self.permission_classes]

    def list(self, request):
        qs = CameraView.objects.filter(drivebc_webcam_id__isnull=False)

        # Optional filter: /api/drivebc/cameras/?id=1150
        camera_id = request.query_params.get('id')
        if camera_id is not None:
            try:
                qs = qs.filter(drivebc_webcam_id=int(camera_id))
            except ValueError:
                return Response(
                    {'detail': 'id must be an integer.'},
                    status=status.HTTP_400_BAD_REQUEST,
                )

        rows = qs.order_by('drivebc_webcam_id').values(
            'name',
            'description',
            'drivebc_webcam_id',
            'orientation',
            'camera__locations_geo_latitude',
            'camera__locations_geo_longitude',
            'maintenance_ip_address',
            'internet_comments',
            'locations_segment',
            'locations_lrs_node',
            'camera__region__name',
            'camera__road__name',
            'locations_highway_section',
            'camera__locations_elevation',
            'camera__weather_station',
            'camera__image_watermark',
            'is_on',
            'controldisappear',
            'camera__on_demand',
            'isnew',
        )

        data = [
            {
                'id': r['drivebc_webcam_id'],
                'cam_internetname': r['name'],
                'cam_internetcaption': r['description'],
                'cam_locationsorientation': r['orientation'],
                'ip_address': r['maintenance_ip_address'],
                'cam_locationsgeo_latitude': r['camera__locations_geo_latitude'],
                'cam_locationsgeo_longitude': r['camera__locations_geo_longitude'],
                'cam_internetcomments': r['internet_comments'],
                'cam_locationssegment': r['locations_segment'],
                'cam_locationslrs_node': r['locations_lrs_node'],
                'cam_locationsregion': r['camera__region__name'],
                'cam_locationshighway': r['camera__road__name'],
                'cam_locationshighway_section': r['locations_highway_section'],
                'cam_locationselevation': r['camera__locations_elevation'],
                'cam_locationsweather_station': r['camera__weather_station'],
                'cam_internetdbc_mark': r['camera__image_watermark'],
                'cam_controldisabled': r['is_on'],
                'cam_controldisappear': r['controldisappear'],
                'cam_maintenanceis_on_demand': r['camera__on_demand'],
                'isNew': r['isnew'],
            }
            for r in rows
        ]

        response = Response(data)
        response['Cache-Control'] = 'no-store'
        return response


def camera_image_proxy(request, webcam_id):
    webcam_id = str(webcam_id)
    if not ID_RE.fullmatch(webcam_id):
        return HttpResponseBadRequest("Invalid webcam id.")

    t = request.GET.get("t", "")
    if t and not CACHE_BUST_RE.fullmatch(t):
        return HttpResponseBadRequest("Invalid t parameter.")

    url = f"https://www.drivebc.ca/images/{webcam_id}.jpg"
    params = {"t": t} if t else None

    try:
        resp = requests.get(
            url,
            params=params,
            timeout=(3, 5),
            allow_redirects=False,
        )
    except requests.exceptions.RequestException:
        logger.warning("Image proxy request failed for webcam %s", webcam_id, exc_info=True)
        return HttpResponse(status=502)

    if resp.status_code != 200:
        return HttpResponseNotFound()

    content_type = resp.headers.get("Content-Type", "image/jpeg")
    if not content_type.lower().startswith("image/"):
        logger.warning("Unexpected content type %r for webcam %s", content_type, webcam_id)
        return HttpResponse(status=502)

    response = HttpResponse(resp.content, content_type=content_type)
    response["X-Content-Type-Options"] = "nosniff"
    return response