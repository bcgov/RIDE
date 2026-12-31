import { useContext, useState, useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { useParams, useNavigate, useSearchParams, useLocation } from "react-router";
import { driveBCCameraUrl, groupCameras, orientationLabel, regionName, roadName } from './helpers.js';
import {
  faPenToSquare,
  faCheck,
  faTrashCan,
  faEllipsisVertical,
  faInfoCircle,
  faClock,
  faRedo,
  faExpand,
  faCircleCheck,
  faArrowUpRight,
  faCloudSun,
  faBolt,
  faFire,
  faXmark,
  faBellConcierge,
} from '@fortawesome/pro-regular-svg-icons';

import { faVideoSlash, faEyeSlash } from '@fortawesome/pro-solid-svg-icons';
import { getCookie } from "../shared/helpers.js";
import { API_HOST } from '../env.js';
import { AuthContext } from '../contexts';
import { BasicsTab, SetupTab, ViewsTab, NotesTab, LogsTab, HistoryTab } from './DetailsTabs.jsx';
import Button from '../components/shared/Button.jsx';
import Switch from '../components/shared/Switch.jsx';
import Flyout, { FlyoutItem, FlyoutSection } from '../components/shared/Flyout.jsx';
import Sidebar, {
  SidebarAccordion,
  SidebarGroup,
  SidebarItem,
  SidebarLayout,
  SidebarNav,
  SidebarSearch,
} from '../components/shared/Sidebar.jsx';
import './CameraDetails.scss';
import DeleteCameraModal from './DeleteCameraModal.jsx';
import Toast from './Toast.jsx';
import TimelapseModal from './TimelapseModal.jsx';
import ServiceRequestModal from './ServiceRequestModal';
import DisableViewModal from './DisableViewModal.jsx';
import DetailsSkeleton, { CameraListSkeleton } from './DetailsSkeleton.jsx';

// The tabs that edit the form behind Save and Undo; Notes, Logs and History save on their own
const SAVEABLE_TABS = new Set(['Basics', 'Setup', 'Views']);

// BC has been on a fixed UTC-7 since the 2026-03-08 spring forward (2:00 AM PST = 10:00 UTC)
const BC_UTC7_START = Date.UTC(2026, 2, 8, 10, 0, 0);
// The transition to "Pacific Time (PCT)" completes on 2026-11-01 at 2:00 AM PDT = 09:00 UTC
const BC_PCT_LABEL_START = Date.UTC(2026, 10, 1, 9, 0, 0);

export const formatTimeWithZone = (date, options = {}, locale = 'en-US') => {
  if (!date || Number.isNaN(date.getTime())) return '';

  const time = date.getTime();
  const usePctLabel = time >= BC_PCT_LABEL_START;

  return new Intl.DateTimeFormat(locale, {
    timeZone: time >= BC_UTC7_START ? 'Etc/GMT+7' : 'America/Vancouver',
    timeZoneName: 'short',
    ...options,
  })
    .formatToParts(date)
    .map((part) => {
      if (part.type === 'dayPeriod') return part.value.toLowerCase();
      if (part.type !== 'timeZoneName') return part.value;
      if (!usePctLabel) return time >= BC_UTC7_START ? 'PDT' : part.value;
      return options.timeZoneName === 'long' ? 'Pacific Time' : 'PCT';
    })
    .join('');
};

const COORDINATE_FIELDS = [
  { key: 'latitude', label: 'Latitude', limit: 90 },
  { key: 'longitude', label: 'Longitude', limit: 180 },
  { key: 'elevation', label: 'Elevation' },
];

export default function CameraDetails({ onBack }) {
  const { authContext } = useContext(AuthContext);
  const isCameraAdmin = !!authContext.is_camera_admin;
  const { id } = useParams();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const location = useLocation();
  const initialViewId =
    searchParams.get('view') ||
    location.state?.selectedViewId ||
    null;

  const DEFAULT_VIEWS = [
    { id: 'new-1', orientation: 'NORTH', description: '', path_to_view_image: '', is_on: false, is_default: false },
    { id: 'new-2', orientation: 'SOUTH', description: '', path_to_view_image: '', is_on: false, is_default: false },
    { id: 'new-3', orientation: 'EAST', description: '', path_to_view_image: '', is_on: false, is_default: false },
    { id: 'new-4', orientation: 'WEST', description: '', path_to_view_image: '', is_on: false, is_default: false },
    { id: 'new-5', orientation: 'NORTHEAST', description: '', path_to_view_image: '', is_on: false, is_default: false },
    { id: 'new-6', orientation: 'NORTHWEST', description: '', path_to_view_image: '', is_on: false, is_default: false },
    { id: 'new-7', orientation: 'SOUTHEAST', description: '', path_to_view_image: '', is_on: false, is_default: false },
    { id: 'new-8', orientation: 'SOUTHWEST', description: '', path_to_view_image: '', is_on: false, is_default: false },
  ];

  const [allCameras, setAllCameras] = useState([]);
  const [isLoadingCameraList, setIsLoadingCameraList] = useState(true);
  const [searchQuery, setSearchQuery] = useState('');
  const [openRegion, setOpenRegion] = useState(null);
  const [openRoad, setOpenRoad] = useState(null);

  const [camera, setCamera] = useState(null);
  // True until the first load of an existing camera finishes; the refresh every minute does not use it
  const [isLoadingCamera, setIsLoadingCamera] = useState(Boolean(id) && id !== 'new');
  const [activeTab, setActiveTab] = useState('Basics');
  // The sliding tab underline: measured from the active tab, and animated only after its first position
  const tabsRef = useRef(null);
  const [tabsReady, setTabsReady] = useState(false);
  const [selectedViewId, setSelectedViewId] = useState(initialViewId);
  const [basicsData, setBasicsData] = useState({
    title: '',
    description: '',
    businessArea: '',
    region: '',
    road: null,
    roadMaintenanceContractor: '',
    electricalContractor: '',
    latitude: '',
    longitude: '',
    elevation: '',
    imageWatermark: '',
    cameraCredit: '',
    cameraCreditUrl: '',
  });

  const [setupData, setSetupData] = useState({
    cameraId: '',
    cameraType: '',
    cameraMake: '',
    cameraInstalled: '',
    cameraLastInspected: '',
    modemInstalled: '',
    connectionType: '',
    connectionProtocol: '',
    communicationType: '',
    powerSource: '',
    communicationDevice: '',
    antenna: '',
    serviceProvider: '',
    updateFrequency: '',
    macAddress: '',
    adminUser: '',
    adminPassword: '',
    hasAdminPassword: false,
    phoneNumber: '',
    serialNumber: '',
    baudRate: '',
    supplyType: '',
    supplySerial: '',
    connectionIpAddress: '',
    connectionPort: '',
    onDemand: '',
    imageUser: '',
    imageUserPassword: '',
    hasImageUserPassword: false,
  });

  const [viewsData, setViewsData] = useState(DEFAULT_VIEWS);
  const [isEditingName, setIsEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState('');
  const [isSavingName, setIsSavingName] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [mainImgFailed, setMainImgFailed] = useState(false);
  const [failedThumbs, setFailedThumbs] = useState({});
  const [isMenuOpen, setIsMenuOpen] = useState(false);
  const menuRef = useRef(null);
  const [isDeleteModalOpen, setIsDeleteModalOpen] = useState(false);
  const [toast, setToast] = useState(null);
  const [isTimelapseModalOpen, setIsTimelapseModalOpen] = useState(false);
  const [isExpandedView, setIsExpandedView] = useState(false);
  const [isServiceRequestModalOpen, setIsServiceRequestModalOpen] = useState(false);
  const [serviceRequestCamera, setServiceRequestCamera] = useState(null);
  const [savedSnapshot, setSavedSnapshot] = useState(null);
  const [disableModalTarget, setDisableModalTarget] = useState(null);
  const isDirtyRef = useRef(false);
  const [connectionTypes, setConnectionTypes] = useState([]);
  const [cameraTypes, setCameraTypes] = useState([]);
  const nameInputRef = useRef(null);
  // Reads either `data.<key>.id` or the flat `data.<key>_id`
  const relId = (data, key) => data[key]?.id ?? data[`${key}_id`] ?? '';
  const pickViewToSelect = (views, initialViewId) => {
    const requested = initialViewId
      ? views.find((view) => String(view.id) === String(initialViewId))
      : null;
    return (
      requested ||
      views.find((view) => view.is_default) ||
      views.find((view) => view.is_on) ||
      views[0]
    );
  };

  const mapBasics = (data) => ({
    title: data.title || '',
    description: data.description || '',
    road: data.road?.id ?? null,
    region: data.region?.id ?? '',
    roadMaintenanceContractor: data.road_maintenance_contractor?.id ?? null,
    electricalContractor: data.electrical_contractor?.id ?? null,
    businessArea: data.business_area?.id ?? null,
    latitude: data.locations_geo_latitude ?? '',
    longitude: data.locations_geo_longitude ?? '',
    elevation: data.locations_elevation ?? '',
    imageWatermark: data.image_watermark || '',
    cameraCredit: data.camera_credit || '',
    cameraCreditUrl: data.camera_credit_url || '',
  });

  const mapSetup = (data) => ({
    cameraId: data.id ?? '',
    cameraType: relId(data, 'camera_type'),
    cameraMake: relId(data, 'camera_make'),
    onDemand: data.on_demand,
    cameraInstalled: data.camera_installed,
    cameraLastInspected: data.camera_last_inspected,
    modemInstalled: data.modem_installed,
    connectionType: relId(data, 'connection_type'),
    connectionProtocol: relId(data, 'connection_protocol'),
    communicationType: relId(data, 'communication_type'),
    powerSource: relId(data, 'power_source'),
    communicationDevice: relId(data, 'communication_device'),
    antenna: relId(data, 'antenna'),
    serviceProvider: relId(data, 'service_provider'),
    updateFrequency: data.update_frequency,
    macAddress: data.mac_address,
    adminUser: data.admin_user,
    adminPassword: data.admin_password ?? '',
    hasAdminPassword: data.has_admin_password ?? false,
    serialNumber: data.serial_number,
    phoneNumber: data.phone_number,
    baudRate: data.baud_rate,
    supplyType: data.supply_type,
    supplySerial: data.supply_serial,
    connectionIpAddress: data.connection_ip_address,
    connectionPort: data.connection_port,
    imageUser: data.image_user ?? '',
    imageUserPassword: '',
    hasImageUserPassword: data.has_image_user_password ?? false,
  });

  const mapView = (view) => ({
    id: String(view.id),
    orientation: view.orientation || '',
    path_to_view_image: view.path_to_view_image || '',
    description: view.description || '',
    is_on: view.is_on ?? true,
    saved_is_on: view.is_on ?? true,
    is_default: view.is_default ?? false,
    display_order: view.display_order ?? 0,
    last_update_attempt: view.last_update_attempt,
    last_update_modified: view.last_update_modified,
    camera_id: view.camera_id,
    drivebc_webcam_id: view.drivebc_webcam_id || null,
    activated: view.activated || null,
    maintenance_ip_address: view.maintenance_ip_address || null,
    ptz_view_id: view.ptz_view_id || '',
  });

  const mapViews = (views) =>
    views?.length
      ? [...views]
          .sort((a, b) => (a.display_order ?? 0) - (b.display_order ?? 0))
          .map(mapView)
      : DEFAULT_VIEWS;

  useEffect(() => {
    const loadList = async (url, setter) => {
      try {
        const response = await fetch(url, { credentials: 'include' });
        if (!response.ok) throw new Error(`Failed to load ${url}`);
        setter(await response.json());
      } catch (err) {
        console.error(err);
      }
    };

    void loadList(`${API_HOST}/api/connection-types/`, setConnectionTypes);
    void loadList(`${API_HOST}/api/camera-types/`, setCameraTypes);
  }, []);

  // 'pull' | 'push' | null, driven by "Pushed or pulled?" in Setup (even before saving)
  const connectionMode = useMemo(() => {
    const selected = connectionTypes.find(
      (t) => String(t.id) === String(setupData.connectionType)
    );
    if (selected?.name === 'Images are pulled') return 'pull';
    if (selected?.name === 'Images are pushed') return 'push';
    return null;
  }, [connectionTypes, setupData.connectionType]);

  const isPtz = useMemo(() => {
    const selected = cameraTypes.find(
      (t) => String(t.id) === String(setupData.cameraType)
    );
    return Boolean(selected?.is_ptz);
  }, [cameraTypes, setupData.cameraType]);

  const handleToggleView = (view) => {
    if (view.is_on) {
      // Turning off — collect the disable reason first
      setDisableModalTarget(view);
      return;
    }

    // Turning on — no form needed, toggle immediately
    void performToggleView(view, true, () => {
      setToast({ message: 'View enabled', variant: 'success' });
x``    }).catch(() => {
      setToast({ message: 'Could not enable the view. Please try again.', variant: 'error' });
    });
  };

  // For changes the server has already saved: update the form and its snapshot,
  // so they don't count as unsaved and other edits are kept.
  const applySavedViewFields = (viewId, fields) => {
    const apply = (views) =>
      views.map((view) => (view.id === String(viewId) ? { ...view, ...fields } : view));

    setViewsData(apply);
    setSavedSnapshot((prev) => {
      const snapshot = JSON.parse(prev);
      return JSON.stringify({ ...snapshot, views: apply(snapshot.views) });
    });
  };

  const performToggleView = async (view, newIsOn, onSuccess, extraFields = {}) => {
    // Optimistic update — camera.views is what the cards actually render from
    setCamera((prev) => ({
      ...prev,
      views: (prev.views || []).map((v) =>
        v.id === view.id ? { ...v, is_on: newIsOn, ...extraFields } : v
      ),
    }));

    try {
      const response = await fetch(`${API_HOST}/api/cameras/${camera.id}/`, {
        credentials: 'include',
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'X-CSRFToken': getCookie('csrftoken'),
        },
        // Only the changed view: this page's copy of the others may be out of date
        body: JSON.stringify({
          views: [{ id: getViewId(view.id), is_on: newIsOn, ...extraFields }],
        }),
      });

      if (!response.ok) {
        throw new Error(`Failed to toggle view: ${response.status}`);
      }

      applySavedViewFields(view.id, { is_on: newIsOn, saved_is_on: newIsOn });
      onSuccess?.();
    } catch (error) {
      console.error('Failed to toggle view:', error);
      // Roll back
      setCamera((prev) => ({
        ...prev,
        views: (prev.views || []).map((v) =>
          v.id === view.id ? { ...v, is_on: view.is_on } : v
        ),
      }));
      throw error; // the caller tells the user
    }
  };

  const handleConfirmDisable = async ({ reason, shortDescription, longDescription }) => {
    const view = disableModalTarget;

    await performToggleView(
      view,
      false,
      () => {
        setDisableModalTarget(null);
        setToast({ message: 'View disabled', variant: 'success' });
      },
      {
        disabled_reason: reason,
        disabled_short_description: shortDescription,
        disabled_long_description: longDescription,
      }
    );
  };



  const startEditingName = () => {
    setNameDraft(basicsData.title);
    setIsEditingName(true);
  };

  const cancelEditingName = () => setIsEditingName(false);

  const showMissingNameToast = () =>
    setToast({ message: 'Location name is required', variant: 'error' });

  const saveEditingName = async () => {
    const title = nameDraft.trim();
    if (!title) {
      showMissingNameToast();
      return;
    }

    // A new camera has nothing to update yet: the name is saved when it is created
    if (!camera || title === camera.title) {
      setBasicsData((prev) => ({ ...prev, title }));
      setIsEditingName(false);
      return;
    }

    try {
      setIsSavingName(true);
      const response = await fetch(`${API_HOST}/api/cameras/${camera.id}/`, {
        credentials: 'include',
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'X-CSRFToken': getCookie('csrftoken'),
        },
        body: JSON.stringify({ title }),
      });

      if (!response.ok) {
        throw new Error(`Failed to update location name: ${response.status}`);
      }

      setCamera(await response.json());
      setBasicsData((prev) => ({ ...prev, title }));
      setSavedSnapshot((prev) => {
        const snapshot = JSON.parse(prev);
        return JSON.stringify({ ...snapshot, basics: { ...snapshot.basics, title } });
      });
      setIsEditingName(false);
      setToast({ message: 'Location name saved', variant: 'success' });
    } catch (error) {
      console.error(error);
      setToast({ message: error.message, variant: 'error' });
    } finally {
      setIsSavingName(false);
    }
  };

  const handleCameraNameKeyDown = (event) => {
    if (event.key === 'Enter') void saveEditingName();
    if (event.key === 'Escape') cancelEditingName();
  };

  const toNumberOrNull = (value) => (value ? Number(value) : null);

  const getViewId = (id) => {
    if (!id) return undefined;
    const numericId = Number(id);
    if (Number.isNaN(numericId) || String(id).startsWith('new-')) {
      return undefined;
    }
    return numericId;
  };

  const buildViewsPayload = (views) => {
    return views.map((view, index) => ({
      id: getViewId(view.id),
      orientation: view.orientation ? view.orientation.toUpperCase() : '',
      path_to_view_image: view.path_to_view_image,
      description: view.description,
      // Only if switched in this form, so an old page can't undo someone else's change
      ...(view.is_on !== view.saved_is_on && { is_on: view.is_on }),
      is_default: view.is_default,
      display_order: index,
      activated: view.activated || null,
      maintenance_ip_address: view.maintenance_ip_address || null,
      ptz_view_id: view.ptz_view_id || '',
    }));
  };

  const handleSave = async () => {
    if (!camera && !basicsData.title) {
      showMissingNameToast();
      return;
    }

    const coordinates = {};
    for (const { key, label, limit } of COORDINATE_FIELDS) {
      const text = String(basicsData[key]).trim();
      const number = Number(text);
      if (!Number.isFinite(number) || Math.abs(number) > limit) {
        const range = limit ? ` between -${limit} and ${limit}` : '';
        setToast({ message: `${label} must be a number${range}`, variant: 'error' });
        return;
      }
      coordinates[key] = text ? number : null;
    }

    setIsSaving(true);
    try {
      const payload = {
        // An existing camera's name is saved on its own, see saveEditingName
        ...(!camera && { title: basicsData.title }),
        description: basicsData.description,
        business_area_id: toNumberOrNull(basicsData.businessArea),
        region_id: toNumberOrNull(basicsData.region),
        road_id: toNumberOrNull(basicsData.road),
        camera_type_id: toNumberOrNull(setupData.cameraType),
        camera_make_id: toNumberOrNull(setupData.cameraMake),
        camera_installed: setupData.cameraInstalled || null,
        camera_last_inspected: setupData.cameraLastInspected || null,
        modem_installed: setupData.modemInstalled || null,
        update_frequency: setupData.updateFrequency || 0,
        mac_address: setupData.macAddress || '',
        admin_user: setupData.adminUser || '',
        admin_password: setupData.adminPassword || '',
        serial_number: setupData.serialNumber || '',
        phone_number: setupData.phoneNumber || '',
        baud_rate: setupData.baudRate ? String(setupData.baudRate) : '',
        supply_type: setupData.supplyType || '',
        supply_serial: setupData.supplySerial || '',
        connection_ip_address: setupData.connectionIpAddress || null,
        connection_port: toNumberOrNull(setupData.connectionPort),
        on_demand: setupData.onDemand === '' ? null : Boolean(setupData.onDemand),
        connection_type_id: toNumberOrNull(setupData.connectionType),
        connection_protocol_id: toNumberOrNull(setupData.connectionProtocol),
        communication_type_id: toNumberOrNull(setupData.communicationType),
        power_source_id: toNumberOrNull(setupData.powerSource),
        communication_device_id: toNumberOrNull(setupData.communicationDevice),
        antenna_id: toNumberOrNull(setupData.antenna),
        service_provider_id: toNumberOrNull(setupData.serviceProvider),
        image_watermark: basicsData.imageWatermark,
        camera_credit: basicsData.cameraCredit,
        camera_credit_url: basicsData.cameraCreditUrl,
        road_maintenance_contractor_id: toNumberOrNull(basicsData.roadMaintenanceContractor),
        electrical_contractor_id: toNumberOrNull(basicsData.electricalContractor),
        locations_geo_latitude: coordinates.latitude,
        locations_geo_longitude: coordinates.longitude,
        locations_elevation: coordinates.elevation,
        views: buildViewsPayload(viewsData),
        image_user: setupData.imageUser || '',
        image_user_password: setupData.imageUserPassword || '',
        ptz_view_id: viewsData.ptz_view_id || '',
      };

      const url = camera ? `${API_HOST}/api/cameras/${camera.id}/` : `${API_HOST}/api/cameras/`;
      const method = camera ? 'PATCH' : 'POST';
      const response = await fetch(url, {
        credentials: 'include',
        method,
        headers: {
          'Content-Type': 'application/json',
          'X-CSRFToken': getCookie('csrftoken'),
        },
        body: JSON.stringify(payload),
      });

      if (!response.ok) {
        throw new Error(`Failed to save camera: ${response.status}`);
      }

      const savedCamera = await response.json();
      setCamera(savedCamera);
      if (!camera) {
        // The new address loads the camera, which fills in the rest of the page
        navigate(`/cameras/${savedCamera.id}`, { replace: true });
        setToast({ message: 'Changes saved', variant: 'success' });
        return;
      }
      const savedViews = mapViews(savedCamera.views);

      // Clear the typed password and show the "password set" placeholder
      const savedSetup = {
        ...setupData,      
        adminUser: savedCamera.admin_user ?? '',
        adminPassword: '',
        hasAdminPassword: savedCamera.has_admin_password ?? false,
        
        imageUser: savedCamera.image_user ?? '',
        imageUserPassword: '',
        hasImageUserPassword: savedCamera.has_image_user_password ?? false,
      };
      setSetupData(savedSetup);
      setViewsData(savedViews);

      if (onBack) onBack(savedCamera);
      setSavedSnapshot(JSON.stringify({ basics: basicsData, setup: savedSetup, views: savedViews }));
      setToast({ message: 'Changes saved', variant: 'success' });
    } catch (error) {
      console.error(error);
      setToast({ message: error.message, variant: 'error' });
    } finally {
      setIsSaving(false);
    }
  };

  const handleDelete = async () => {
    if (!id) return;

    try {
      const response = await fetch(`${API_HOST}/api/cameras/${id}/`, {
        method: 'DELETE',
        credentials: 'include',
        headers: {
          'X-CSRFToken': getCookie('csrftoken'),
        },
      });

      if (!response.ok) {
        const errorText = await response.text();
        console.error('Camera delete failed:', { status: response.status, response: errorText });
        throw new Error(`Failed to delete camera: ${response.status}`);
      }

      setIsDeleteModalOpen(false);
      setToast({ message: 'Camera successfully deleted', variant: 'success' });

      window.setTimeout(() => {
        navigate('/cameras');
      }, 800);
    } catch (error) {
      console.error('Failed to delete camera:', error);
      setToast({ message: error.message, variant: 'error' });
    }
  };

  const applyInitialSelection = (data) => {
    if (data.views?.length) {
      setSelectedViewId(String(pickViewToSelect(data.views, initialViewId).id));
    } else {
      setSelectedViewId(null);
    }

    setOpenRegion(regionName(data));
    setOpenRoad(`${regionName(data)}-${roadName(data)}`);
  };

  const loadCamera = async ({ background = false } = {}) => {
    try {
      const response = await fetch(`${API_HOST}/api/cameras/${id}/`, { credentials: 'include' });
      if (!response.ok) {
        throw new Error(`Failed to load camera: ${response.status}`);
      }

      const data = await response.json();

      // Checked after the awaits above, so it reflects what the user did
      // while the request was in flight.
      const hasUnsavedEdits = background && isDirtyRef.current;

      // Always refresh what the cards render from
      setCamera(data);

      // A background refresh must not touch the form, the snapshot, the
      // selected view or the sidebar expansion state.
      if (hasUnsavedEdits) return;

      if (!background) {
        applyInitialSelection(data);
      }

      const newBasics = mapBasics(data);
      const newSetup = mapSetup(data);
      const newViews = mapViews(data.views);

      setBasicsData(newBasics);
      setSetupData(newSetup);
      setViewsData(newViews);
      setSavedSnapshot(JSON.stringify({ basics: newBasics, setup: newSetup, views: newViews }));
    } catch (error) {
      console.error('Failed to load camera details:', error);
    }
  };

  useLayoutEffect(() => {
    const nav = tabsRef.current;
    if (!nav) return undefined;

    const placeUnderline = () => {
      const active = nav.querySelector('.tab-btn.active');
      if (!active) return;
      nav.style.setProperty('--tab-x', `${active.offsetLeft}px`);
      nav.style.setProperty('--tab-width', `${active.offsetWidth}px`);
    };

    placeUnderline();
    const frame = requestAnimationFrame(() => setTabsReady(true));
    window.addEventListener('resize', placeUnderline);
    void document.fonts?.ready.then(placeUnderline);

    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('resize', placeUnderline);
    };
  }, [activeTab, isLoadingCamera, isExpandedView]);

  // Refresh every minute to get the latest data (image timestamps, logs).
  // Background refreshes never overwrite unsaved form edits.
  useEffect(() => {
    if (!id || id === 'new') return undefined;
    const intervalId = window.setInterval(() => {
      void loadCamera({ background: true });
    }, 60 * 1000);

    return () => {
      window.clearInterval(intervalId);
    };
  }, [id]);

  useEffect(() => {
    const fetchAllCameras = async () => {
      try {
        const res = await fetch(`${API_HOST}/api/cameras/`, { credentials: 'include' });
        if (res.ok) {
          const data = await res.json();
          setAllCameras(data);
        }
      } catch (err) {
        console.error('Failed to load camera hierarchy:', err);
      } finally {
        setIsLoadingCameraList(false);
      }
    };

    void fetchAllCameras();
  }, []);


  useEffect(() => {
    // Don't carry a half-typed name over to another camera
    setIsEditingName(false);

    if (id && id !== 'new') {
      setIsLoadingCamera(true);
      void loadCamera().finally(() => setIsLoadingCamera(false));
    } else {
      setIsLoadingCamera(false);
      // New camera: nothing to fetch yet. Snapshot the initial (empty)
      // form state so isDirty only flips true once the user actually
      // changes something — otherwise Save stays disabled forever.
      setSavedSnapshot(
        JSON.stringify({ basics: basicsData, setup: setupData, views: viewsData })
      );
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  const isDirty = useMemo(() => {
    if (!savedSnapshot) return false;
    return (
      JSON.stringify({ basics: basicsData, setup: setupData, views: viewsData }) !==
      savedSnapshot
    );
  }, [basicsData, setupData, viewsData, savedSnapshot]);

  isDirtyRef.current = isDirty;

  const handleUndoChanges = () => {
    if (!savedSnapshot) return;
    const { basics, setup, views } = JSON.parse(savedSnapshot);
    setBasicsData(basics);
    setSetupData(setup);
    setViewsData(views);
  };

  useEffect(() => {
    const handleClickOutside = (event) => {
      if (menuRef.current && !menuRef.current.contains(event.target)) {
        setIsMenuOpen(false);
      }
    };

    if (isMenuOpen) {
      document.addEventListener('mousedown', handleClickOutside);
    }
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [isMenuOpen]);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), 4000);
    return () => window.clearTimeout(timer);
  }, [toast]);

  useEffect(() => {
    if (isEditingName) {
      nameInputRef.current?.focus();
      nameInputRef.current?.select();
    }
  }, [isEditingName]);

  const cameraHierarchy = useMemo(() => {
    const term = searchQuery.toLowerCase();

    return groupCameras(allCameras.filter((cam) =>
      cam.title?.toLowerCase().includes(term) || roadName(cam).toLowerCase().includes(term)
    ));
  }, [allCameras, searchQuery]);

  // One region and one road open at a time
  const toggleRegion = (region) => {
    setOpenRegion((prev) => (prev === region ? null : region));
  };

  const toggleRoad = (key) => {
    setOpenRoad((prev) => (prev === key ? null : key));
  };

  const handleBasicsChange = (field, value) => {
    setBasicsData((prev) => ({ ...prev, [field]: value }));
  };

  const handleSetupChange = (field, value) => {
    setSetupData((prev) => ({ ...prev, [field]: value }));
  };

  // The server has already saved the new credentials, so the snapshot gets them too.
  // The password goes in the form only: that keeps it visible until the user saves or undoes,
  // because a background refresh skips a form with unsaved edits.
  const handlePasswordGenerated = (savedFields, password) => {
    setSetupData((prev) => ({ ...prev, ...savedFields, ...password }));
    setSavedSnapshot((prev) => {
      const snapshot = JSON.parse(prev);
      return JSON.stringify({ ...snapshot, setup: { ...snapshot.setup, ...savedFields } });
    });
  };

  const handleSetDefaultView = (selectedId) => {
    setViewsData((prev) =>
      prev.map((view) => ({
        ...view,
        is_default: view.id === selectedId,
      }))
    );
  };

  const handleViewSelect = (viewId) => {
    const stringViewId = String(viewId);
    setSelectedViewId(stringViewId);
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.set('view', stringViewId);
        return next;
      },
      { replace: true }
    );
  };

  const getProxiedImageUrl = (view, cameraId) => {
    if (!view) return '';
    if (view.drivebc_webcam_id) {
      return `${API_HOST}/api/cameras/${cameraId}/image-proxy/?webcam_id=${view.drivebc_webcam_id}&t=${Date.now()}`;
    }
    return view.image_url || '';
  };

  const getMainViewForImage = (cam, preferredViewId) => {
    const views = cam?.views;
    if (!views || views.length === 0) return null;

    if (preferredViewId) {
      const preferred = views.find((view) => String(view.id) === String(preferredViewId));
      if (preferred?.image_url || preferred?.drivebc_webcam_id) return preferred;
    }

    return (
      views.find((view) => view.is_default) ||
      views.find((view) => view.is_on) ||
      views[0] ||
      null
    );
  };

  const renderViewCard = (view, { expanded = false } = {}) => {
    const isSelected = selectedViewId != null && String(view.id) === String(selectedViewId);

    const formattedTime = view.last_update_modified
        ? formatTimeWithZone(new Date(view.last_update_modified), {
        hour: '2-digit',
        minute: '2-digit',
      }).replace(/(\d{4}),/, '$1')
    : 'N/A';


    const thumbnail = (
      <div className={`view-card-image ${!view.is_on ? 'view-card-image--off' : ''}`}>
        {(view.image_url || view.drivebc_webcam_id) && !failedThumbs[view.id] ? (
          <img
            src={getProxiedImageUrl(view, camera?.id)}
            alt={view.orientation}
            onError={() =>
              setFailedThumbs((prev) => ({ ...prev, [view.id]: true }))
            }
          />
        ) : (
          <div className="placeholder-thumb placeholder-thumb--unavailable">
            <FontAwesomeIcon icon={faVideoSlash} />
          </div>
        )}

        {!view.is_on && (
          <span className="camera-off-badge">
            <FontAwesomeIcon icon={faEyeSlash} />
          </span>
        )}
      </div>
    );

    return (
      <div
        key={view.id}
        className={`view-card ${expanded ? 'view-card--expanded' : ''} ${
          isSelected ? 'selected' : ''
        }`}
      >
        {expanded ? (
          thumbnail
        ) : (
          <button
            type="button"
            className="view-card-select-area"
            onClick={() => handleViewSelect(view.id)}
            aria-pressed={isSelected}
            aria-label={`Select ${view.orientation} view`}
          >
            {thumbnail}
          </button>
        )}

        <div className="view-card-footer">
          <label className="view-info-left">
            <Switch
              checked={view.is_on}
              onChange={() => handleToggleView(view)}
              title={view.is_on ? 'Active' : 'Inactive'}
            />
            <span className="direction-label">
              {orientationLabel(view.orientation)}
            </span>
          </label>

          <div className="view-info-right">
            <FontAwesomeIcon icon={faRedo} className="timestamp-icon" />
            <span>{formattedTime}</span>
          </div>
        </div>
      </div>
    );
  };

  const mainImageUrl = useMemo(() => {
    const view = getMainViewForImage(camera, selectedViewId);
    return getProxiedImageUrl(view, camera?.id);
  }, [camera, selectedViewId]);

  const currentView = useMemo(() => {
    return getMainViewForImage(camera, selectedViewId);
  }, [camera, selectedViewId]);

  useEffect(() => {
    setMainImgFailed(false);
  }, [mainImageUrl]);

  const viewsList = [...(camera?.views || [])]
    .filter((view) => !!(view.image_url || view.drivebc_webcam_id))
    .sort((a, b) => (a.display_order ?? 0) - (b.display_order ?? 0));

  const driveBCWebcamId = useMemo(() => {
    if (currentView?.drivebc_webcam_id) {
      return currentView.drivebc_webcam_id;
    }
    const withWebcam = (camera?.views || []).find((v) => v.drivebc_webcam_id);
    return withWebcam?.drivebc_webcam_id || null;
  }, [camera, currentView]);

  return (
    <>
      <SidebarLayout
        sidebar={!isExpandedView && (
          <Sidebar backTo="/cameras/">
            <SidebarSearch value={searchQuery} onChange={setSearchQuery} />

            <SidebarNav>
              {isLoadingCameraList && <CameraListSkeleton />}
              {!isLoadingCameraList && cameraHierarchy.map(({ region, roads }) => (
                <SidebarGroup
                  key={region}
                  title={region}
                  open={searchQuery !== '' || openRegion === region}
                  onToggle={() => toggleRegion(region)}
                >
                  {roads.map(({ road, cameras }) => {
                    const roadKey = `${region}-${road}`;

                    return (
                      <SidebarAccordion
                        key={roadKey}
                        title={road}
                        open={searchQuery !== '' || openRoad === roadKey}
                        onToggle={() => toggleRoad(roadKey)}
                      >
                        {cameras.map((item) => (
                          <SidebarItem
                            key={item.id}
                            selected={String(item.id) === String(id)}
                            onClick={() => navigate(`/cameras/${item.id}`)}
                          >
                            {item.title}
                          </SidebarItem>
                        ))}
                      </SidebarAccordion>
                    );
                  })}
                </SidebarGroup>
              ))}
            </SidebarNav>
          </Sidebar>
        )}
      >
      {isLoadingCamera ? (
        <DetailsSkeleton />
      ) : (
        <div className="camera-details-container fade-in">
          <header className="details-header">
            <div className="title-section">
              {isEditingName ? (
                <>
                  <input
                    ref={nameInputRef}
                    type="text"
                    className="camera-name-input"
                    aria-label="Location name"
                    maxLength={255}
                    value={nameDraft}
                    onChange={(event) => setNameDraft(event.target.value)}
                    onKeyDown={handleCameraNameKeyDown}
                    disabled={isSavingName}
                  />
                  <Button onClick={saveEditingName} disabled={isSavingName}>
                    Save
                    <FontAwesomeIcon icon={faCheck} />
                  </Button>
                  <Button variant="tertiary" onClick={cancelEditingName} disabled={isSavingName}>
                    Cancel
                    <FontAwesomeIcon icon={faXmark} />
                  </Button>
                </>
              ) : (
                <>
                  <h1>{basicsData.title || 'New Camera'}</h1>
                  {isCameraAdmin && (
                    <Button variant="icon" aria-label="Edit location name" onClick={startEditingName}>
                      <FontAwesomeIcon icon={faPenToSquare} />
                    </Button>
                  )}
                  {camera?.on_demand && (
                    <span className="badge-ondemand">
                      <FontAwesomeIcon icon={faInfoCircle} />
                      On-demand
                    </span>
                  )}
                </>
              )}
            </div>

            <div className="actions-toolbar">
              {isCameraAdmin && (
                <Button
                  variant="secondary"
                  onClick={() => {
                    setIsServiceRequestModalOpen(true);
                    setServiceRequestCamera(camera);
                  }}
                >
                  <FontAwesomeIcon icon={faBellConcierge} />
                  Request service
                </Button>
              )}

            {driveBCWebcamId && (
              <Button
                variant="tertiary"
                onClick={() =>
                  window.open(
                    driveBCCameraUrl(driveBCWebcamId),
                    '_blank',
                    'noopener,noreferrer',
                  )
                }
              >
                <FontAwesomeIcon icon={faArrowUpRight} />
                View on DriveBC
              </Button>
            )}

              {isCameraAdmin && (
                <Button
                  variant="danger"
                  aria-label="Delete camera location"
                  onClick={() => setIsDeleteModalOpen(true)}
                >
                  <FontAwesomeIcon icon={faTrashCan} />
                  Delete location
                </Button>
              )}

              <div className="context-menu-wrapper" ref={menuRef}>
                <Button
                  variant="icon"
                  outlined
                  extraClasses="no-border-btn"
                  onClick={() => setIsMenuOpen((prev) => !prev)}
                  aria-label="More options"
                  aria-expanded={isMenuOpen}
                >
                  <FontAwesomeIcon icon={faEllipsisVertical} />
                </Button>
                <Flyout open={isMenuOpen}>
                  <FlyoutSection title="More">
                    <FlyoutItem
                      icon={<FontAwesomeIcon icon={faClock} />}
                      href="https://timelapse.drivebc.ca"
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      Timelapse
                    </FlyoutItem>

                    <FlyoutItem
                      icon={<FontAwesomeIcon icon={faCloudSun} transform="flip-h" />}
                      href="https://weather.gc.ca"
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      Weather
                    </FlyoutItem>

                    <FlyoutItem icon={<FontAwesomeIcon icon={faBolt} />} href="https://motigeo.th.gov.bc.ca/twm/?c=status&lon=-123.88174907463682&lat=52.17618544635798&z=6.696738113187132&sb=1&">
                      Electrical outages
                    </FlyoutItem>

                    <FlyoutItem icon={<FontAwesomeIcon icon={faFire} />} href="https://motigeo.th.gov.bc.ca/twm/?c=status&lon=-123.88174907463682&lat=52.17618544635798&z=6.696738113187132&sb=1&">
                      Forest fires
                    </FlyoutItem>
                  </FlyoutSection>
                </Flyout>
              </div>
            </div>
          </header>

          {isExpandedView ? (
            <div className="expanded-views-section">
              <div className="expanded-views-header">
                <h2>Showing all camera views</h2>
                <Button variant="secondary" onClick={() => setIsExpandedView(false)}>
                  <FontAwesomeIcon icon={faXmark} />
                  Close expanded view
                </Button>
              </div>

              <div className="expanded-views-grid">
                {viewsList
                  // .filter((view) => view.is_on ?? true)
                  .map((view) => renderViewCard(view, { expanded: true }))}
              </div>
            </div>
          ) : (
            <div className={`details-grid${isCameraAdmin ? '' : ' details-grid--no-settings'}`}>
              <div className="media-scroll">
                <div className="media-pane">
                  <div className="main-preview-card">
                    <div className="preview-toolbar">
                      <span className="current-view-label">
                        {orientationLabel(currentView?.orientation) || 'Camera'}
                      </span>

                      <Button variant="secondary" onClick={() => setIsTimelapseModalOpen(true)}>
                        <FontAwesomeIcon icon={faClock} />
                        View timelapse
                      </Button>
                    </div>

                    <div className="main-image-wrapper">
                      {mainImageUrl && !mainImgFailed ? (
                        <img
                          src={mainImageUrl}
                          alt={camera?.title || 'Camera view'}
                          onError={() => setMainImgFailed(true)}
                        />
                      ) : (
                        <div className="image-placeholder">
                          <FontAwesomeIcon icon={faVideoSlash} />
                          <span className="image-unavailable-badge">
                            Unavailable
                          </span>
                        </div>
                      )}
                    </div>
                  </div>

                  <div className="views-section">
                    <div className="views-header">
                      <h2>Camera views</h2>
                      <Button variant="secondary" onClick={() => setIsExpandedView(true)}>
                        <FontAwesomeIcon icon={faExpand} />
                        Expand all views
                      </Button>
                    </div>

                    <div className="views-grid">
                      {viewsList
                        .map((view) => renderViewCard(view))}
                    </div>
                  </div>
                </div>
              </div>

              {isCameraAdmin && (
                <div className="form-pane">
                  <h2 className="form-pane-title">Camera location settings</h2>

                  <nav className={`details-tabs${tabsReady ? ' is-ready' : ''}`} ref={tabsRef}>
                    {['Basics', 'Setup', 'Views', 'Notes', 'Logs', 'History'].map((tab) => (
                      <button
                        key={tab}
                        type="button"
                        className={`tab-btn ${activeTab === tab ? 'active' : ''}`}
                        onClick={() => setActiveTab(tab)}
                      >
                        {tab}
                      </button>
                    ))}
                  </nav>

                  {activeTab === 'Basics' && (
                    <BasicsTab basicsData={basicsData} onChange={handleBasicsChange} />
                  )}

                  {activeTab === 'Setup' && (
                    <SetupTab
                      setupData={setupData}
                      onChange={handleSetupChange}
                      onPasswordGenerated={handlePasswordGenerated}
                      cameraId={id}
                    />
                  )}

                  {activeTab === 'Views' && (
                    <ViewsTab
                      views={viewsData}
                      onChange={setViewsData}
                      onViewSaved={applySavedViewFields}
                      onSetDefault={handleSetDefaultView}
                      isPtz={isPtz}
                      connectionMode={connectionMode}
                      imageUserData={{
                        imageUser: setupData.imageUser,
                        password: setupData.imageUserPassword,
                        hasPassword: setupData.hasImageUserPassword,
                      }}
                      onImageUserChange={(field, value) =>
                        handleSetupChange(field === 'imageUser' ? 'imageUser' : 'imageUserPassword', value)
                      }
                      onPasswordGenerated={handlePasswordGenerated}
                      cameraId={id}
                    />
                  )}

                  {activeTab === 'Notes' && <NotesTab cameraId={camera?.id} />}
                  {activeTab === 'Logs' && <LogsTab cameraId={camera?.id} />}
                  {activeTab === 'History' && <HistoryTab cameraId={camera?.id} />}

                  {SAVEABLE_TABS.has(activeTab) && (
                    <footer className="form-footer">
                      <Button onClick={handleSave} disabled={!isDirty || isSaving}>
                        <FontAwesomeIcon icon={faCircleCheck} />
                        Save all changes
                      </Button>

                      <Button variant="tertiary" onClick={handleUndoChanges} disabled={!isDirty}>
                        Undo changes
                      </Button>
                    </footer>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      )}
      </SidebarLayout>

      {isDeleteModalOpen && (
        <DeleteCameraModal
          onClose={() => setIsDeleteModalOpen(false)}
          onConfirm={handleDelete}
        />
      )}

      {toast && (
        <Toast
          message={toast.message}
          variant={toast.variant}
          onClose={() => setToast(null)}
        />
      )}

      {isTimelapseModalOpen && (
        <TimelapseModal
          camera={camera}
          selectedView={getMainViewForImage(camera, selectedViewId)}
          onClose={() => setIsTimelapseModalOpen(false)}
        />
      )}

      {isServiceRequestModalOpen && (
        <ServiceRequestModal
          camera={serviceRequestCamera}
          onClose={() => {
            setIsServiceRequestModalOpen(false);
            setServiceRequestCamera(null);
          }}
          onSuccess={() => {
            setToast({ message: 'Service request sent successfully', variant: 'success' });
          }}
        />
      )}

      {disableModalTarget && (
        <DisableViewModal
          camera={camera}
          view={disableModalTarget}
          onClose={() => setDisableModalTarget(null)}
          onConfirm={handleConfirmDisable}
        />
      )}
    </>
  );
}
