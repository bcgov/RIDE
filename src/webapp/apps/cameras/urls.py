from django.urls import path

from rest_framework.routers import DefaultRouter

from .views import CameraReportSettingsViewSet, CameraViewSet, ImageIngestionViewSet, DriveBCViewSet, RegionViewSet, RoadMaintenanceContractorViewSet, RoadViewSet, BusinessAreaViewSet, ElectricalContractorViewSet, CameraTypeViewSet, CameraMakeViewSet, ConnectionTypeViewSet, ConnectionProtocolViewSet, CommunicationTypeViewSet, PowerSourceViewSet, CommunicationDeviceViewSet, AntennaeViewSet, ServiceProviderViewSet, CameraNoteViewSet, CameraLogViewSet, CameraHistoryViewSet, ServiceRequestCcsViewSet, CameraDefaultMessagingViewSet, CamerasOrderViewSet

router = DefaultRouter()
router.register(r"cameras", CameraViewSet, basename="camera")
router.register(r'regions', RegionViewSet, basename='region')
router.register(r'roads-and-highways', RoadViewSet, basename='roads-and-highways')
router.register(r'road-maintenance-contractors', RoadMaintenanceContractorViewSet, basename='road-maintenance-contractor')
router.register(r'business-areas', BusinessAreaViewSet, basename='business-area')
router.register(r'electrical-contractors', ElectricalContractorViewSet, basename='electrical-contractor')
router.register(r'camera-types', CameraTypeViewSet, basename='cameratype')
router.register(r'camera-makes', CameraMakeViewSet, basename='cameramake')
router.register(r'connection-types', ConnectionTypeViewSet, basename='connectiontype')
router.register(r'connection-protocols', ConnectionProtocolViewSet, basename='connectionprotocol')
router.register(r'communication-types', CommunicationTypeViewSet, basename='communicationtype')
router.register(r'power-sources', PowerSourceViewSet, basename='powersource')
router.register(r'communication-devices', CommunicationDeviceViewSet, basename='communicationdevice')
router.register(r'antennaes', AntennaeViewSet, basename='antenna')
router.register(r'service-providers', ServiceProviderViewSet, basename='serviceprovider')
router.register(r'cameras/(?P<camera_id>[^/.]+)/notes', CameraNoteViewSet, basename='camera-notes')
router.register(r'cameras/(?P<camera_id>[^/.]+)/logs', CameraLogViewSet, basename='camera-logs')
router.register(r"cameras/(?P<camera_id>[^/.]+)/history", CameraHistoryViewSet, basename="camera-history")
router.register(r"camera-report-settings", CameraReportSettingsViewSet, basename="camera-report-settings")
router.register(r"imageingestion/cameras", ImageIngestionViewSet, basename="image-ingestion")
router.register(r"drivebc/cameras", DriveBCViewSet, basename="drivebc-cameras")
urlpatterns = router.urls
urlpatterns += [
    path(
        "service-request-ccs/",
        ServiceRequestCcsViewSet.as_view({
            "get": "list",
            "put": "update",
            "patch": "partial_update",
        }),
        name="service-request-ccs",
    ),

    path(
            "camera-default-messaging/",
            CameraDefaultMessagingViewSet.as_view({
                "get": "list",
                "put": "update",
                "patch": "partial_update",
            }),
            name="camera-default-messaging",
        ),
        
    path(
                "cameras-order/",
                CamerasOrderViewSet.as_view({
                    "get": "list",
                    "put": "update",
                    "patch": "partial_update",
                }),
                name="cameras-order",
            )
    
]