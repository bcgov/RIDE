from datetime import timedelta

from django.db import models
from django.utils import timezone
from django.conf import settings
from django.core.exceptions import ValidationError
import re
from .fields import EncryptedTextField
from django.db import connection, transaction
from django.db.models import Max

WEBCAM_ID_LOCK_KEY = 482001  # any constant int, used only for this lock

def next_drivebc_webcam_id():
    """Highest existing drivebc_webcam_id + 1. Must run inside a transaction."""
    with connection.cursor() as cursor:
        # Held until the outermost transaction commits, so concurrent saves queue up
        cursor.execute("SELECT pg_advisory_xact_lock(%s)", [WEBCAM_ID_LOCK_KEY])
    current_max = CameraView.objects.aggregate(m=Max('drivebc_webcam_id'))['m'] or 0
    return current_max + 1


class BaseLookupModel(models.Model):
    """Abstract base class for standard lookup/reference tables."""
    name = models.CharField(max_length=255, unique=True)
    description = models.TextField(blank=True)
    is_active = models.BooleanField(default=True)

    class Meta:
        abstract = True
        ordering = ["name"]

    def __str__(self):
        return self.name


class Road(BaseLookupModel):
    """MOTT managed roads and highways."""
    code = models.CharField(max_length=50, blank=True, help_text="e.g. Hwy 1, Hwy 99")
    display_order = models.IntegerField(default=0)

    class Meta:
        verbose_name = "Road / Highway"
        verbose_name_plural = "Roads & Highways"


class Region(BaseLookupModel):
    """Transportation regions."""
    number = models.PositiveIntegerField(null=True, blank=True)
    display_order = models.IntegerField(default=0)

class CameraType(BaseLookupModel):
    """Type/category of camera."""
    display_order = models.PositiveIntegerField(default=0)
    is_ptz = models.BooleanField(
        default=False,
        help_text="Whether cameras of this type support pan-tilt-zoom controls.",
    )

class CameraMake(BaseLookupModel):
    """Camera manufacturer/make."""
    display_order = models.PositiveIntegerField(default=0)


class RoadMaintenanceContractor(BaseLookupModel):
    """Road maintenance service providers / contractors."""
    contact_email = models.EmailField(null=True, blank=True)
    contact_phone = models.CharField(max_length=30, blank=True)
    display_order = models.PositiveIntegerField(default=0)


class ElectricalContractor(BaseLookupModel):
    """Electrical service contractors."""
    contact_email = models.EmailField(null=True, blank=True)
    contact_phone = models.CharField(max_length=30, blank=True)
    display_order = models.PositiveIntegerField(default=0)


class BusinessArea(BaseLookupModel):
    """Business areas or operational districts."""
    code = models.CharField(max_length=50, blank=True)
    display_order = models.PositiveIntegerField(default=0)


class ConnectionType(BaseLookupModel):
    """Type of network/data connection (e.g., Cellular, Fiber, Satellite)."""
    display_order = models.IntegerField(default=0)


class ConnectionProtocol(BaseLookupModel):
    """Protocol used for connection (e.g., HTTP, HTTPS, RTSP, SNMP)."""
    display_order = models.IntegerField(default=0)


class CommunicationType(BaseLookupModel):
    """Type of communication method (e.g., Serial, IP, Wireless)."""
    display_order = models.PositiveIntegerField(default=0)


class CommunicationDevice(BaseLookupModel):
    """Hardware device for comms (e.g., Modem model, Router model)."""
    model_number = models.CharField(max_length=100, blank=True)
    display_order = models.PositiveIntegerField(default=0)


class Antenna(BaseLookupModel):
    """Antenna type/hardware used for wireless links."""
    gain_dbi = models.DecimalField(max_digits=5, decimal_places=2, null=True, blank=True)
    display_order = models.PositiveIntegerField(default=0)


class ServiceProvider(BaseLookupModel):
    """Telecom / ISP service providers (e.g., Telus, Rogers)."""
    account_number = models.CharField(max_length=100, blank=True)
    display_order = models.PositiveIntegerField(default=0)


class PowerSource(BaseLookupModel):
    """Power grid / generation source (e.g., Solar, AC Grid, Battery)."""
    display_order = models.IntegerField(default=0)

class Camera(models.Model):

    # ============================================================
    # Camera Identification
    # ============================================================
    title = models.CharField(max_length=255, blank=True)
    description = models.CharField(max_length=255, blank=True)

    # Visible on DriveBC
    visible = models.BooleanField(
        default=True,
        help_text="Whether this camera is visible to DriveBC users.",
    )

    # Is camera marked delayed
    marked_delayed = models.BooleanField(
        default=False,
        help_text="Whether this camera is marked delayed.",
    )

    camera_type = models.ForeignKey(
        CameraType,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="cameras",
    )

    camera_make = models.ForeignKey(
        CameraMake,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="cameras",
    )

    # ============================================================ 
    # Location & Jurisdiction
    # ============================================================ 
    road = models.ForeignKey(
        Road,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="cameras",
        verbose_name="Road / Highway",
    )
    region = models.ForeignKey(
        Region,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="cameras",
    )
    business_area = models.ForeignKey(
        BusinessArea,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="cameras",
    )

    # ============================================================ 
    # Contractors
    # ============================================================ 
    road_maintenance_contractor = models.ForeignKey(
        RoadMaintenanceContractor,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="cameras",
    )
    electrical_contractor = models.ForeignKey(
        ElectricalContractor,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="cameras",
    )

    # ============================================================ 
    # Networking & Comms Infrastructure
    # ============================================================ 
    connection_type = models.ForeignKey(
        ConnectionType,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="cameras",
    )
    connection_protocol = models.ForeignKey(
        ConnectionProtocol,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="cameras",
    )
    communication_type = models.ForeignKey(
        CommunicationType,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="cameras",
    )
    communication_device = models.ForeignKey(
        CommunicationDevice,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="cameras",
    )
    antenna = models.ForeignKey(
        Antenna,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="cameras",
    )
    service_provider = models.ForeignKey(
        ServiceProvider,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="cameras",
    )

    # ============================================================ 
    # Power
    # ============================================================ 
    power_source = models.ForeignKey(
        PowerSource,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="cameras",
    )

    # ============================================================
    # Location Coordinates
    # ============================================================
    locations_geo_latitude = models.FloatField(
        null=True,
        blank=True,
        verbose_name="Latitude",
    )
    locations_geo_longitude = models.FloatField(
        null=True,
        blank=True,
        verbose_name="Longitude",
    )
    locations_elevation = models.FloatField(
        null=True,
        blank=True,
        verbose_name="Elevation (metres)",
    )
    weather_station = models.CharField(
        max_length=255,
        blank=True,
        verbose_name="Weather Station",
    )

    # ============================================================
    # Optional Display Info
    # ============================================================
    image_watermark = models.CharField(max_length=255, blank=True)
    camera_credit = models.CharField(max_length=255, blank=True)
    camera_credit_url = models.URLField(max_length=500, null=True, blank=True)

    created = models.DateTimeField(default=timezone.now, editable=False)
    last_updated = models.DateTimeField(auto_now=True, editable=False)

    camera_installed = models.DateTimeField(default=timezone.now, null=True, blank=True)
    camera_last_inspected = models.DateTimeField(default=timezone.now, null=True, blank=True)
    modem_installed = models.DateTimeField(default=timezone.now, null=True, blank=True)

    on_demand = models.BooleanField(
            default=False,
            help_text="Whether this camera is on demand.",
            null=True,
        )
    update_frequency = models.IntegerField(default=0, blank=True, null=True)
    mac_address = models.CharField(max_length=50, blank=True)
    admin_user = models.CharField(max_length=20, blank=True)
    # Encrypted at rest (Fernet). Write-only in the API
    admin_password = EncryptedTextField(blank=True)

    # Credentials used by the image server. The password is encrypted at rest
    # and must only be accepted as write-only input by the API.
    image_user = models.CharField(max_length=255, blank=True)
    image_user_password = EncryptedTextField(blank=True)

    @property
    def has_admin_password(self):
            """Expose admin password presence without returning the password itself."""
            return bool(self.admin_password)
    @property
    def has_image_user_password(self):
        """Expose password presence without returning the password itself."""
        return bool(self.image_user_password)
    serial_number = models.CharField(max_length=50, blank=True)
    phone_number = models.CharField(max_length=50, blank=True)
    baud_rate = models.CharField(max_length=20, blank=True)
    supply_type = models.CharField(max_length=50, blank=True)
    supply_serial = models.CharField(max_length=50, blank=True)
    connection_ip_address = models.GenericIPAddressField(
        null=True, blank=True,
        help_text="IP address for FTP/pull connections"
    )
    connection_port = models.PositiveIntegerField(
        null=True, blank=True,
        help_text="Port for FTP/pull connections"
    )
    display_order = models.IntegerField(default=0, blank=True, null=True)

    def __str__(self):
        return self.title or f"Camera {self.pk}"


class CameraView(models.Model):

    # Image times older than this say nothing about the camera itself
    STATUS_MAX_AGE = timedelta(minutes=5)

    class Orientation(models.TextChoices):
        NORTH = "NORTH", "North"
        SOUTH = "SOUTH", "South"
        EAST = "EAST", "East"
        WEST = "WEST", "West"
        NORTHEAST = "NORTHEAST", "Northeast"
        NORTHWEST = "NORTHWEST", "Northwest"
        SOUTHEAST = "SOUTHEAST", "Southeast"
        SOUTHWEST = "SOUTHWEST", "Southwest"

    camera = models.ForeignKey(
        Camera,
        on_delete=models.CASCADE,
        related_name="views",
    )

    name = models.CharField(
        max_length=255, 
        blank=True,
    )

    description = models.CharField(
        max_length=255,
        blank=True,
    )

    orientation = models.CharField(max_length=50, blank=True)

    image_url = models.URLField(
        null=True,
        blank=True,
    )

    path_to_view_image = models.URLField(
            null=True,
            blank=True,
        )

    drivebc_webcam_id = models.PositiveIntegerField(
        null=True,
        blank=True,
        db_index=True,
        unique=True,
    )

    image_name = models.CharField(
        max_length=255,
        blank=True,
    )

    display_order = models.PositiveIntegerField(default=0)

    is_on = models.BooleanField(default=True)

    is_default = models.BooleanField(default=False)

    disabled_reason = models.CharField(max_length=255, blank=True)
    disabled_short_description = models.CharField(max_length=255, blank=True)
    disabled_long_description = models.TextField(blank=True)

    last_update_attempt = models.DateTimeField(default=timezone.now, null=True, blank=True)
    last_update_modified = models.DateTimeField(default=timezone.now, null=True, blank=True)
    # The moment last_update_modified was known to be current
    status_as_of = models.DateTimeField(null=True, blank=True, editable=False)
    # Usual gap between images, in seconds
    update_period_mean = models.FloatField(default=300, editable=False)
    update_period_stddev = models.FloatField(default=0, editable=False)
    activated = models.DateTimeField(default=timezone.now, null=True, blank=True)
    maintenance_ip_address = models.GenericIPAddressField(
            null=True, blank=True,
            help_text="IP address for maintenance connections"
        )
    ptz_view_id = models.CharField(
        max_length=50,
        blank=True,
        help_text="Identifier of the PTZ view associated with this camera view.",
    )

    # ============================================================
    # DriveBC-specific fields
    # ============================================================
    internet_comments = models.TextField(blank=True)
    locations_segment = models.CharField(max_length=255, blank=True)
    locations_lrs_node = models.CharField(max_length=255, blank=True)
    locations_highway_section = models.CharField(max_length=255, blank=True)
    controldisappear = models.BooleanField(default=False)
    isnew = models.BooleanField(default=False)

    @property
    def status(self):
        """'stale', 'delayed', 'unavailable' (can't tell), or '' when fine or off. Same limits as DriveBC."""
        if not self.is_on:
            return ''
        if self.status_as_of is None or timezone.now() - self.status_as_of > self.STATUS_MAX_AGE:
            return 'unavailable'
        if self.last_update_modified is None:
            return ''

        age = (self.status_as_of - self.last_update_modified).total_seconds()
        mean, stddev = self.update_period_mean, self.update_period_stddev
        if age > 2 * mean + 2 * stddev:
            return 'delayed'
        if age > max(1.1 * mean, mean + 2 * stddev):
            return 'stale'
        return ''

    def save(self, *args, **kwargs):
        # Existing behaviour: legacy views carry the webcam id in their image URL
        if self.image_url:
            match = re.search(r'/(\d+)\.jpg(?:\?.*)?$', self.image_url)
            if match:
                self.drivebc_webcam_id = int(match.group(1))

        # New: a view that is on and still has no id gets the next one
        if self.is_on and self.drivebc_webcam_id is None:
            with transaction.atomic():
                self.drivebc_webcam_id = next_drivebc_webcam_id()
                update_fields = kwargs.get('update_fields')
                if update_fields is not None:
                    kwargs['update_fields'] = {*update_fields, 'drivebc_webcam_id'}
                return super().save(*args, **kwargs)

        return super().save(*args, **kwargs)

class CameraNote(models.Model):
    camera = models.ForeignKey(
        Camera,
        on_delete=models.CASCADE,
        related_name='notes',
    )
    author = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.PROTECT,
    )
    content = models.TextField()
    created = models.DateTimeField(auto_now_add=True)
    updated = models.DateTimeField(auto_now=True)

    class Meta:
        ordering = ['-created']  # reverse chronological, matches your wireframe

    def __str__(self):
        return f"Note by {self.author} on {self.camera}"


class CameraLog(models.Model):
    camera = models.ForeignKey(
            Camera,
            on_delete=models.CASCADE,
            related_name='logs',
        )
    timestamp = models.DateTimeField(default=timezone.now, db_index=True)
    message = models.TextField()
    is_error = models.BooleanField(default=False)
    view = models.ForeignKey(CameraView, null=True, blank=True, on_delete=models.SET_NULL)

    class Meta:
        ordering = ["-timestamp"]
        constraints = [
            models.UniqueConstraint(
                fields=["view", "timestamp", "is_error"],
                name="uniq_cameralog_view_ts_error",
            )
        ]

    def __str__(self):
        return f"{self.camera} - {self.timestamp} - {self.message}"

class CameraHistory(models.Model):
    ACTION_TYPES = [
        ("create", "Create"),
        ("update", "Update"),
        ("visibility-off", "Visibility Off"),
        ("visibility-on", "Visibility On"),
        ("add", "Add"),
        ("remove", "Remove"),
    ]

    camera = models.ForeignKey(
        Camera,
        on_delete=models.CASCADE,
        related_name="history",
    )

    user = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="camera_history",
    )

    action_type = models.CharField(
        max_length=50,
        choices=ACTION_TYPES,
    )

    category = models.CharField(
        max_length=100,
        blank=True,
    )

    description = models.TextField()

    # Store before/after values when useful
    changes = models.JSONField(
        default=dict,
        blank=True,
    )

    created_at = models.DateTimeField(
        auto_now_add=True,
    )

    class Meta:
        ordering = ["-created_at"]

    def __str__(self):
        return f"{self.camera} - {self.action_type} - {self.created_at}"


class CameraReportSettings(models.Model):
    selected_fields = models.JSONField(default=list)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        verbose_name_plural = "Camera report settings"

class ServiceRequestCcs(models.Model):
    service_request_ccs = models.JSONField(default=list)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        verbose_name_plural = "Service request CCs"

class CameraDefaultMessaging(models.Model):
    disabled_reason_default = models.CharField(
        max_length=255,
        blank=True,
        default='',
        help_text='Reason for disabling view',
    )
    disabled_short_description = models.CharField(
        max_length=255,
        blank=True,
        default='',
        help_text='Short description for disabled view',
    )
    disabled_long_description = models.TextField(
        blank=True,
        default='',
        help_text='Long description for disabled view',
    )

    class Meta:
        verbose_name = 'Default messaging'
        verbose_name_plural = 'Default messaging'

    def save(self, *args, **kwargs):
        self.pk = 1  # always overwrite the same row
        super().save(*args, **kwargs)

    def delete(self, *args, **kwargs):
        pass  # prevent deletion

    def clean(self):
        if CameraDefaultMessaging.objects.exclude(pk=self.pk).exists():
            raise ValidationError('There can only be one CameraDefaultMessaging instance.')

    @classmethod
    def load(cls):
        obj, _ = cls.objects.get_or_create(pk=1)
        return obj

    def __str__(self):
        return 'Default messaging'
