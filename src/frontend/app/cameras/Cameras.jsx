import { useEffect, useMemo, useState, useRef, useContext } from 'react';
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { Link, useNavigate } from "react-router";
import { orientationLabel, isCameraDelayed, isCameraNonFunctional } from './helpers.js';
import {
  faRotate,
  faEllipsisVertical,
  faCirclePlus,
  faFile,
  faCloudSun,
  faBolt,
  faFire,
  faCopy,
  faVideoSlash
} from '@fortawesome/pro-regular-svg-icons';
import { faEyeSlash } from '@fortawesome/pro-solid-svg-icons';
import ServiceRequestModal from './ServiceRequestModal';
import DisableViewModal from './DisableViewModal.jsx';
import ExportReportModal from './ExportReportModal.jsx';
import Toast from './Toast.jsx';
import CamerasSkeleton from './CamerasSkeleton.jsx';
import Button from '../components/shared/Button.jsx';
import Switch from '../components/shared/Switch.jsx';
import SearchInput from '../components/shared/SearchInput.jsx';
import Flyout, { FlyoutItem, FlyoutSection } from '../components/shared/Flyout.jsx';
import Sidebar, { SidebarLayout, SidebarNav, SidebarOptionsAccordion } from '../components/shared/Sidebar.jsx';
import { AuthContext } from '../contexts';
import { getCookie } from '../shared/helpers.js';
import './Cameras.scss';
import { API_HOST } from '../env.js';
import { WrenchIcon } from './WrenchIcon';

/*
 * Return a useful display name for the camera highway group.
 */
function getCameraName(camera) {
  return (
    camera.road?.name ||
    'Unnamed camera'
  );
}

function CameraViewCard({ view, camera, onSelectCamera, onToggleView }) {
  const direction = orientationLabel(view.orientation);
  const imageUrl = view.image_url || '';
  const [imgFailed, setImgFailed] = useState(false);
  const isOn = !!view.is_on;
  const isStale = view.marked_stale ?? camera.marked_stale;
  const isDelayed = isCameraDelayed(camera);
  const isUnavailable = !imageUrl || imgFailed;

  return (
    <div className="camera-card">
      <button
        type="button"
        className={['camera-image', !isOn && 'camera-image--off', isStale && 'camera-image--stale', isDelayed && 'camera-image--delayed'].filter(Boolean).join(' ')}
        onClick={() => onSelectCamera?.(camera, view)}
      >
        {isUnavailable ? (
          <div className="camera-image-placeholder">
            <FontAwesomeIcon icon={faVideoSlash} />
            <span className="camera-status camera-status--unavailable">
              Stale
            </span>
          </div>
        ) : (
          <img
            src={imageUrl}
            alt={`${getCameraName(camera)} ${direction}`}
            loading="lazy"
            decoding="async"
            onError={() => setImgFailed(true)}
          />
        )}

        {!isUnavailable && !isOn && (
          <span className="camera-off-badge">
            <FontAwesomeIcon icon={faEyeSlash} />
          </span>
        )}

        {/* Stale/Delayed reflect DriveBC feed health, so they surface
            even when the thumbnail itself is unavailable. */}
        {isStale && (
          <span className="camera-status camera-status--stale">Stale</span>
        )}

        {isDelayed && (
          <span className="camera-status camera-status--delayed">Delayed</span>
        )}
      </button>

      <label className="camera-card-footer">
        <Switch
          checked={isOn}
          onChange={() => onToggleView?.(camera, view)}
        />
        <span className="camera-direction">{direction || 'Camera'}</span>
      </label>
    </div>
  );
}

const formatRelativeTime = (dateString, now = Date.now()) => {
  if (!dateString) {
    return 'Unknown';
  }

  const updated = new Date(dateString).getTime();

  const diffSeconds = Math.floor(
    (now - updated) / 1000
  );

  if (diffSeconds < 60) {
    return 'Just now';
  }

  const minutes = Math.floor(diffSeconds / 60);

  if (minutes === 1) {
    return '1 minute ago';
  }

  if (minutes < 60) {
    return `${minutes} minutes ago`;
  }

  const hours = Math.floor(minutes / 60);

  if (hours === 1) {
    return '1 hour ago';
  }

  return `${hours} hours ago`;
};


function RelativeUpdateTime({ lastUpdated }) {
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const intervalId = window.setInterval(() => {
      setNow(Date.now());
    }, 60 * 1000);

    return () => {
      window.clearInterval(intervalId);
    };
  }, []);

  const relativeTime = formatRelativeTime(lastUpdated, now);

  return <span>{relativeTime}</span>;
}


/*
 * One row = one camera, with all of its views shown as thumbnails.
 */
function CameraRow({
  camera,
  onViewLocation,
  onServiceRequest,
  onClone,
  onSelectCamera,
  isCameraRole,
  isCameraAdmin,
  onToggleView,
}) {
  const [isMenuOpen, setIsMenuOpen] = useState(false);
  const menuRef = useRef(null);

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

  const viewsList = (
    camera.views ||
    camera.cameraview_set ||
    []
  ).filter((view) => !!view.image_url);

  const latestUpdated = viewsList
    .map((view) => view.last_update_modified)
    .filter(Boolean)
    .sort(
      (a, b) =>
        new Date(b) - new Date(a)
    )[0];

  return (
    <section className="camera-location">
      <div className="camera-location-header">
        <div className="camera-location-meta">
          <h4 className="camera-landmark">
            <Link to={`/cameras/${camera.id}`} state={{ camera }} className="camera-landmark__link">
              {camera.title}
            </Link>
          </h4>
          <div className="camera-update-time">
            <FontAwesomeIcon icon={faRotate} />
            <RelativeUpdateTime lastUpdated={latestUpdated} />
          </div>
        </div>

        <div className="camera-location-actions">
          <span className="camera-view-location">
            <Button variant="tertiary" onClick={() => onViewLocation?.(camera)}>
              View location
            </Button>
          </span>

          {isCameraAdmin && (
            <div className="camera-header-menu" ref={menuRef}>
              <Button
                variant="tertiary"
                size="sm"
                pill
                onClick={() => setIsMenuOpen((prev) => !prev)}
                aria-label="Location options"
                aria-expanded={isMenuOpen}
              >
                <FontAwesomeIcon icon={faEllipsisVertical} />
                More
              </Button>

              <Flyout open={isMenuOpen}>
                <FlyoutSection>
                  <FlyoutItem
                    icon={<WrenchIcon />}
                    onClick={() => {
                      setIsMenuOpen(false);
                      onServiceRequest?.(camera);
                    }}
                  >
                    Service request
                  </FlyoutItem>

                  <FlyoutItem
                    icon={<FontAwesomeIcon icon={faCopy} />}
                    onClick={() => {
                      setIsMenuOpen(false);
                      onClone?.(camera);
                    }}
                  >
                    Clone camera location
                  </FlyoutItem>
                </FlyoutSection>
              </Flyout>
            </div>
          )}
        </div>
      </div>

      <div className="camera-cards">
        {viewsList.map((view) => (
          <CameraViewCard
            key={view.id}
            view={view}
            camera={camera}
            onSelectCamera={onSelectCamera}
            onToggleView={onToggleView}
          />
        ))}
      </div>
    </section>
  );
}

/*
 * Highway group — maps each camera straight to a CameraRow.
 */
function CameraHighwayGroup({
  highwayName,
  cameras,
  onSelectCamera,
  onViewLocation,
  onServiceRequest,
  onClone,
  isCameraRole,
  isCameraAdmin,
  onToggleView,
}) {
  return (
    <section className="camera-highway-group">
      <h2>{highwayName}</h2>

      {cameras.map((camera) => (
        <CameraRow
          key={camera.id}
          camera={camera}
          onSelectCamera={onSelectCamera}
          onViewLocation={onViewLocation}
          onServiceRequest={onServiceRequest}
          onClone={onClone}
          isCameraRole={isCameraRole}
          isCameraAdmin={isCameraAdmin}
          onToggleView={onToggleView}
        />
      ))}
    </section>
  );
}

/*
 * List / Compact segmented switch.
 * Placeholder for now: it only tracks which option is selected and does not
 * change how the cameras are rendered yet.
 */
const VIEW_MODES = [
  { value: 'list', label: 'List' },
  { value: 'compact', label: 'Compact' },
];

function ViewModeSwitch({ value, onChange }) {
  return (
    <fieldset className="view-mode-switch">
      {VIEW_MODES.map((mode) => (
        <button
          key={mode.value}
          type="button"
          className={[
            'view-mode-switch__option',
            value === mode.value && 'view-mode-switch__option--active',
          ].filter(Boolean).join(' ')}
          aria-pressed={value === mode.value}
          onClick={() => onChange?.(mode.value)}
        >
          {mode.label}
        </button>
      ))}
    </fieldset>
  );
}

export default function Cameras() {
  const [cameras, setCameras] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [search, setSearch] = useState('');
  const [region, setRegion] = useState('');
  const [highway, setHighway] = useState('');
  const [status, setStatus] = useState('');
  const [visibility, setVisibility] = useState('');
  const [cameraType, setCameraType] = useState('');
  const [communicationType, setCommunicationType] = useState('');
  const [powerSource, setPowerSource] = useState('');
  const [viewMode, setViewMode] = useState('compact'); // 'list' | 'compact' (not wired up yet)
  const [serviceRequestCamera, setServiceRequestCamera] = useState(null);
  const [isServiceRequestModalOpen, setIsServiceRequestModalOpen] = useState(false);
  const [serviceRequestSent, setServiceRequestSent] = useState(false);
  const { authContext } = useContext(AuthContext);
  const isCameraRole = !!authContext.is_camera_role || !!authContext.is_camera_admin;
  const isCameraAdmin = !!authContext.is_camera_admin;
  const [disableModalTarget, setDisableModalTarget] = useState(null);
  const [toast, setToast] = useState(null);
  const [isExportModalOpen, setIsExportModalOpen] = useState(false);
  const navigate = useNavigate();

  const handleToggleView = (camera, view) => {
    const turningOff = !!view.is_on;

    if (turningOff) {
      // Don't toggle yet — collect the disable reason first
      setDisableModalTarget({ camera, view });
      return;
    }

    // Turning on — no form needed, just toggle + confirm
    void performToggle(camera, view, true, () => {
      setToast({ message: 'View enabled on DriveBC', variant: 'enabled' });
    });
  };

  const performToggle = async (camera, view, newIsOn, onSuccess, extraFields = {}) => {
    // Optimistic update
    setCameras((prev) =>
      prev.map((cam) =>
        cam.id !== camera.id
          ? cam
          : {
              ...cam,
              views: (cam.views || cam.cameraview_set || []).map((v) =>
                v.id === view.id ? { ...v, is_on: newIsOn } : v
              ),
            }
      )
    );

    try {
      const updatedViews = (camera.views || camera.cameraview_set || []).map((v) => ({
        id: v.id,
        is_on: v.id === view.id ? newIsOn : v.is_on,
        ...(v.id === view.id ? extraFields : {}),
      }));

      const response = await fetch(`${API_HOST}/api/cameras/${camera.id}/`, {
        method: 'PATCH',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          'X-CSRFToken': getCookie('csrftoken'),
        },
        body: JSON.stringify({ views: updatedViews }),
      });

      if (!response.ok) {
        const errorBody = await response.json().catch(() => null);
        console.error('Toggle view failed:', response.status, errorBody);
        throw new Error(`Failed to toggle view: ${response.status}`);
      }

      onSuccess?.();
    } catch (error) {
      console.error('Failed to toggle view:', error);

      // Roll back on failure
      setCameras((prev) =>
        prev.map((cam) =>
          cam.id !== camera.id
            ? cam
            : {
                ...cam,
                views: (cam.views || cam.cameraview_set || []).map((v) =>
                  v.id === view.id ? { ...v, is_on: view.is_on } : v
                ),
              }
        )
      );
    }
  };

  const handleConfirmDisable = async ({ reason, shortDescription, longDescription }) => {
    const { camera, view } = disableModalTarget;

    await performToggle(
      camera,
      view,
      false,
      () => {
        setDisableModalTarget(null);
        setToast({ message: 'View disabled on DriveBC', variant: 'disabled' });
      },
      {
        disabled_reason: reason,
        disabled_short_description: shortDescription,
        disabled_long_description: longDescription,
      }
    );
  };

  const loadCameras = async () => {
    try {
      setLoading(true);
      setError(null);

      const [cameraResponse, driveBCResponse] = await Promise.all([
        fetch(`${API_HOST}/api/cameras/`, {
          credentials: 'include',
          headers: {
            'Accept': 'application/json',
          },
        }),
        loadDriveBCWebcams(),
      ]);

      if (!cameraResponse.ok) {
        throw new Error(
          `Failed to load cameras: ${cameraResponse.status}`
        );
      }

      const cameraData = await cameraResponse.json();
      const driveBCWebcams = driveBCResponse;
      const driveBCWebcamMap = new Map(
        driveBCWebcams.map((webcam) => [
          String(webcam.id),
          webcam,
        ])
      );

      /*
      * Merge DriveBC live status into each camera view.
      */
      const mergedCameras = cameraData.map((camera) => ({
        ...camera,

        views: (camera.views || camera.cameraview_set || []).map(
          (view) => {
            const webcam = driveBCWebcamMap.get(
              String(view.drivebc_webcam_id)
            );

            if (!webcam) {
              return view;
            }

            return {
              ...view,

              is_on: view.is_on,

              marked_stale: webcam.marked_stale,

              marked_delayed: webcam.marked_delayed,

              last_update_modified:
                webcam.last_update_modified,

              last_update_attempt:
                webcam.last_update_attempt,

              update_period_mean:
                webcam.update_period_mean,

              image_url: view.drivebc_webcam_id
                ? `${API_HOST}/api/cameras/${camera.id}/image-proxy/?webcam_id=${view.drivebc_webcam_id}&t=${Date.now()}`
                : view.image_url,
            };
          }
        ),
      }));

      setCameras(mergedCameras);
    } catch (err) {
      console.log('Failed to load cameras:', err);
      setError(err.message);
    } finally {
      setLoading(false);
    }
  };

  const refreshDriveBCData = async () => {
    try {
      const driveBCWebcams = await loadDriveBCWebcams();

      const driveBCWebcamMap = new Map(
        driveBCWebcams.map((webcam) => [
          String(webcam.id),
          webcam,
        ])
      );

      setCameras((currentCameras) =>
        currentCameras.map((camera) => ({
          ...camera,

          views: (
            camera.views ||
            camera.cameraview_set ||
            []
          ).map((view) => {
            const webcam = driveBCWebcamMap.get(
              String(view.drivebc_webcam_id)
            );

            if (!webcam) {
              return view;
            }

            return {
              ...view,

              marked_stale: webcam.marked_stale,
              marked_delayed: webcam.marked_delayed,

              last_update_modified:
                webcam.last_update_modified,

              last_update_attempt:
                webcam.last_update_attempt,

              update_period_mean:
                webcam.update_period_mean,

              image_url: view.drivebc_webcam_id
                ? `${API_HOST}/api/cameras/${camera.id}/image-proxy/?webcam_id=${view.drivebc_webcam_id}&t=${Date.now()}`
                : view.image_url,
            };
          }),
        }))
      );
    } catch (error) {
      console.error(
        'Failed to refresh DriveBC data:',
        error
      );
    }
  };

  const loadDriveBCWebcams = async () => {
    const response = await fetch(
      `${API_HOST}/api/cameras/drivebc-webcam/`,
      { credentials: 'include' }
    );
      if (!response.ok) {
        throw new Error(
          `Failed to load DriveBC webcams: ${response.status}`
        );
      }

      return response.json();
    };


  useEffect(() => {
    void loadCameras();
  }, []);

  useEffect(() => {
    const intervalId = window.setInterval(() => {
      void refreshDriveBCData();
    }, 60 * 1000);

    return () => {
      window.clearInterval(intervalId);
    };
  }, []);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), 4000);
    return () => window.clearTimeout(timer);
  }, [toast]);

  const regions = useMemo(() => {
    return [
      ...new Set(
        cameras
          .map((camera) =>
            camera.region?.name ||
            ''
          )
          .filter(Boolean)
      ),
    ].sort((a, b) => a.localeCompare(b));
  }, [cameras]);

  const cameraTypes = useMemo(() => {
    return [
      ...new Set(
        cameras
          .map((camera) => camera.camera_type?.name)
          .filter(Boolean)
      ),
    ].sort((a, b) => a.localeCompare(b));
  }, [cameras]);

  const communicationTypes = useMemo(() => {
    return [
      ...new Set(
        cameras
          .map((camera) => camera.communication_type?.name)
          .filter(Boolean)
      ),
    ].sort((a, b) => a.localeCompare(b));
  }, [cameras]);

  const powerSources = useMemo(() => {
    return [
      ...new Set(
        cameras
          .map((camera) => camera.power_source?.name)
          .filter(Boolean)
      ),
    ].sort((a, b) => a.localeCompare(b));
  }, [cameras]);


  const highways = useMemo(() => {
    return [
      ...new Set(
        cameras
          .map((camera) => camera.road?.name)
          .filter(Boolean)
      ),
    ].sort((a, b) => a.localeCompare(b));
  }, [cameras]);

  const filteredCameras = useMemo(() => {
    const term = search.trim().toLowerCase();

    return cameras.filter((camera) => {
      const cameraRegion = camera.region?.name || '';
      const cameraHighway = camera.road?.name || '';
      const cameraCameraType = camera.camera_type?.name || '';

      /*
      * Search
      */
      const viewsSearchable = (camera.views || [])
        .map(
          (view) =>
            `${view.description || ''} ${
              view.orientation || ''
            }`
        )
        .join(' ');

      const searchable = [
        camera.title,
        camera.description,
        camera.road?.name,
        camera.id,
        viewsSearchable,
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();

      /*
      * Check whether the camera matches each filter.
      */
      const matchesSearch =
        !term || searchable.includes(term);

      const matchesRegion =
        !region || cameraRegion === region;

      const matchesHighway =
        !highway || cameraHighway === highway;

      const matchesStatus =
        !status ||
        (status === 'Delayed' && isCameraDelayed(camera)) ||
        (status === 'Non-functions' && isCameraNonFunctional(camera));

      const matchesVisibility =
        !visibility ||
        (visibility === 'Visible on DriveBC' &&
          camera.visible !== false) ||
        (visibility === 'Hidden on DriveBC' &&
          camera.visible === false);

      const matchesCameraType =
        !cameraType || cameraCameraType === cameraType;

      const cameraCommunicationType = camera.communication_type?.name || '';

      const matchesCommunicationType =
        !communicationType || cameraCommunicationType === communicationType;


      const cameraPowerSource = camera.power_source?.name || '';

      const matchesPowerSource =
        !powerSource || cameraPowerSource === powerSource;

      /*
      * OR logic:
      *
      * If no filters are selected, show everything.
      * Otherwise, show the camera if it matches
      * ANY selected filter.
      */
      const hasFilters =
        term ||
        region ||
        highway ||
        status ||
        visibility ||
        cameraType ||
        communicationType ||
        powerSource;

      if (!hasFilters) {
        return true;
      }

      return (
        (term && matchesSearch) ||
        (region && matchesRegion) ||
        (highway && matchesHighway) ||
        (status && matchesStatus) ||
        (visibility && matchesVisibility) ||
        (cameraType && matchesCameraType) ||
        (communicationType && matchesCommunicationType) ||
        (powerSource && matchesPowerSource)
      );
    });
  }, [
    cameras,
    search,
    region,
    highway,
    status,
    visibility,
    cameraType,
    communicationType,
    powerSource,
  ]);


  /*
   * Group cameras by highway. Each entry stays a *list of cameras*
   * CameraHighwayGroup renders one row per camera.
   */
  const cameraGroups = useMemo(() => {
    const groups = new Map();

    filteredCameras.forEach((camera) => {
      const roadName = camera.road?.name || 'Other';

      if (!groups.has(roadName)) {
        groups.set(roadName, []);
      }

      groups.get(roadName).push(camera);
    });

    return Array.from(groups.entries())
      .map(([roadName, cameras]) => ({
        roadName,
        cameras: [...cameras].sort((a, b) => {
          const orderA =
            a.display_order == null
              ? Number.MAX_SAFE_INTEGER
              : Number(a.display_order);

          const orderB =
            b.display_order == null
              ? Number.MAX_SAFE_INTEGER
              : Number(b.display_order);

          if (orderA !== orderB) {
            return orderA - orderB;
          }

          // Optional tie-breaker
          return (a.title || '').localeCompare(
            b.title || '',
            undefined,
            { numeric: true, sensitivity: 'base' }
          );
        }),
      }))
      .sort((a, b) =>
        a.roadName.localeCompare(
          b.roadName,
          undefined,
          {
            numeric: true,
            sensitivity: 'base',
          }
        )
      );
  }, [filteredCameras]);

  const clearFilters = () => {
    setRegion('');
    setHighway('');
    setStatus('');
    setVisibility('');
    setCameraType('');
    setCommunicationType('');
    setPowerSource('');
  };

  // Context Menu State
  const [isHeaderMenuOpen, setIsHeaderMenuOpen] = useState(false);
  const headerMenuRef = useRef(null);
  useEffect(() => {
    const handleOutsideClick = (event) => {
      if (
        headerMenuRef.current &&
        !headerMenuRef.current.contains(event.target)
      ) {
        setIsHeaderMenuOpen(false);
      }
    };

    document.addEventListener('mousedown', handleOutsideClick);

    return () => {
      document.removeEventListener('mousedown', handleOutsideClick);
    };
  }, [isHeaderMenuOpen]);

  if (loading) {
    return <CamerasSkeleton />;
  }

  const handleExportReport = async () => {
    try {
      // 1. Retrieve saved field selections from the backend
      const settingsResponse = await fetch(
         `${API_HOST}/api/camera-report-settings/fields/`, 
         { 
          method: 'GET', 
          credentials: 'include', 
        } 
        ); 

        if (!settingsResponse.ok) { 
            throw new Error( `Failed to retrieve report fields: ${settingsResponse.status}` );
        } 
         
        const settings = await settingsResponse.json(); 
        const selectedFields = settings.selected_fields || [];

      // 2. Build URL with fields query parameter if selections exist
      const url = new URL(`${API_HOST}/api/cameras/export/`);
      if (selectedFields.length > 0) {
        url.searchParams.append('fields', selectedFields.join(','));
      }

      // 3. Fetch CSV report with configured fields
      const response = await fetch(url.toString(), {
        method: 'GET',
        credentials: 'include',
      });

      if (!response.ok) {
        throw new Error(`Failed to export report: ${response.status}`);
      }

      const blob = await response.blob();
      const blobUrl = window.URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = blobUrl;
      a.download = `camera-report-${new Date().toISOString().slice(0, 10)}.csv`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.URL.revokeObjectURL(blobUrl);

      setIsExportModalOpen(false);
      setToast({ message: 'Report exported successfully', variant: 'success' });
    } catch (err) {
      console.error('Export failed:', err);
      setToast({ message: 'Failed to export report', variant: 'danger' });
    }
  };

  

  return (
    <>
    
      <SidebarLayout
        sidebar={
          <Sidebar title="Filters" onClear={clearFilters}>
            <SidebarNav>
              <div className="cameras-filters">
                <SidebarOptionsAccordion
                title="Regions"
                value={region}
                options={regions}
                onChange={setRegion} />
              </div>
              
              <div className="cameras-filters">
                <SidebarOptionsAccordion
                title="Roads"
                value={highway}
                options={highways}
                onChange={setHighway} />
              </div>
              
              <div className="cameras-filters">
                <SidebarOptionsAccordion
                title="Statuses"
                value={status}
                options={[
                  'Delayed',
                  'Non-functions',
                ]}
                onChange={setStatus} />
              </div>
              
              <div className="cameras-filters">
                <SidebarOptionsAccordion
                title="Visibility"
                value={visibility}
                options={[
                  'Visible on DriveBC',
                  'Hidden on DriveBC',
                ]}
                onChange={setVisibility} />
              </div>
              
              <div className="cameras-filters">
                <SidebarOptionsAccordion
                title="Camera types"
                value={cameraType}
                options={cameraTypes}
                onChange={setCameraType} />
              </div>
              
              <div className="cameras-filters">
                <SidebarOptionsAccordion
                title="Communication methods"
                value={communicationType}
                options={communicationTypes}
                onChange={setCommunicationType} />
              </div>
              
              <div className="cameras-filters">
                <SidebarOptionsAccordion
                title="Power sources"
                value={powerSource}
                options={powerSources}
                onChange={setPowerSource} />       
              </div>
              
            </SidebarNav>
          </Sidebar>
        }
      >
        <div className="camera-content-wrapper fade-in">
          <div className="cameras-header">
            <div>
              <h1>Cameras</h1>

              <div className="camera-count">
                Filtered to {filteredCameras.length}{' '}
                camera locations
              </div>
            </div>


            {/* Context Menu Container */}
            <div className="camera-header-menu" ref={headerMenuRef}>
              <Button
                variant="icon"
                outlined
                extraClasses="circle-menu-btn"
                onClick={() => setIsHeaderMenuOpen((prev) => !prev)}
                aria-label="More options"
                aria-expanded={isHeaderMenuOpen}
              >
                <FontAwesomeIcon icon={faEllipsisVertical} />
              </Button>

              <Flyout open={isHeaderMenuOpen}>
                {isCameraAdmin && (
                  <FlyoutSection title="Actions">
                    <FlyoutItem
                      to="/cameras/new"
                      icon={<FontAwesomeIcon icon={faCirclePlus} />}
                      onClick={() => setIsHeaderMenuOpen(false)}
                    >
                      New camera
                    </FlyoutItem>

                    <FlyoutItem
                      icon={<FontAwesomeIcon icon={faFile} />}
                      onClick={() => {
                        setIsExportModalOpen(true);
                        setIsHeaderMenuOpen(false);
                      }}
                    >
                      Export report
                    </FlyoutItem>

                    <FlyoutItem
                      to="/cameras/settings?setting=service-providers"
                      icon={<WrenchIcon />}
                      onClick={() => setIsHeaderMenuOpen(false)}
                    >
                      Manage settings
                    </FlyoutItem>
                  </FlyoutSection>
                )}

                <FlyoutSection title="External links">
                  <FlyoutItem
                    external
                    icon={<FontAwesomeIcon icon={faCloudSun} transform="flip-h" />}
                    href="https://weather.gc.ca"
                  >
                    Weather
                  </FlyoutItem>

                  <FlyoutItem external icon={<FontAwesomeIcon icon={faBolt} />} href="https://motigeo.th.gov.bc.ca/twm/?c=status&lon=-123.88174907463682&lat=52.17618544635798&z=6.696738113187132&sb=1&">
                    Electrical outages
                  </FlyoutItem>

                  <FlyoutItem external icon={<FontAwesomeIcon icon={faFire} />} href="https://motigeo.th.gov.bc.ca/twm/?c=status&lon=-123.88174907463682&lat=52.17618544635798&z=6.696738113187132&sb=1&">
                    Forest fires
                  </FlyoutItem>
                </FlyoutSection>
              </Flyout>
            </div>
          </div>


          {error && (
            <div className="cameras-error">
              {error}
            </div>
          )}

          {/* SEARCH + VIEW MODE SWITCH */}
          <div className="camera-toolbar">
            <SearchInput className="camera-search" value={search} onChange={setSearch} />

            {/* Placeholder: List / Compact switch (no behaviour yet) */}
            <ViewModeSwitch value={viewMode} onChange={setViewMode} />
          </div>

          {/* MAIN CAMERA CONTENT */}
          <main className="camera-content">

            {/* CAMERA GROUPS */}
            <div className="camera-groups">
              {cameraGroups.map(({ roadName, cameras }) => (
                <CameraHighwayGroup
                  key={roadName}
                  highwayName={roadName}
                  cameras={cameras}
                  isCameraRole={isCameraRole}
                  isCameraAdmin={isCameraAdmin}
                  onToggleView={handleToggleView}
                  onSelectCamera={(camera, view) => {
                    const viewQuery = view?.id ? `?view=${view.id}` : '';

                    navigate(
                      `/cameras/${camera.id}${viewQuery}`,
                      {
                        state: {
                          camera,
                          selectedViewId: view?.id,
                        },
                      }
                    );
                  }}
                  onViewLocation={(camera) => {
                    const cameraViews =
                      camera.views || camera.cameraview_set || [];

                    const viewWithWebcam = cameraViews.find(
                      (view) => view.drivebc_webcam_id
                    );

                    if (!viewWithWebcam) {
                      console.warn(
                        'No DriveBC webcam id available for camera',
                        camera.id
                      );
                      return;
                    }

                    window.open(
                      `https://drivebc.ca/cameras/${viewWithWebcam.drivebc_webcam_id}`,
                      '_blank',
                      'noopener,noreferrer'
                    );
                  }}
                  onServiceRequest={(camera) => {
                    setServiceRequestCamera(camera);
                    setIsServiceRequestModalOpen(true);
                  }}
                  onClone={async (camera) => {
                      try {
                        const response = await fetch(
                          `${API_HOST}/api/cameras/${camera.id}/clone/`,
                          {
                            method: 'POST',
                            credentials: 'include',
                            headers: {
                              'Content-Type': 'application/json',
                              'X-CSRFToken': getCookie('csrftoken'),
                            },
                          }
                        );

                        if (!response.ok) {
                          throw new Error(
                            `Failed to clone camera location: ${response.status}`
                          );
                        }

                        const clonedCamera = await response.json();

                        // Go directly to edit page for the newly cloned location
                        navigate(`/cameras/${clonedCamera.id}/`);
                      } catch (error) {
                        console.error('Clone camera location failed:', error);
                        setError(error.message);
                      }
                    }}
                />
              ))}

            </div>


            {filteredCameras.length === 0 && (
              <div className="camera-no-results">
                No cameras match the search and
                filtering criteria selected.
              </div>
            )}

          </main>

        </div>
      </SidebarLayout>

      {isServiceRequestModalOpen && (
        <ServiceRequestModal
          camera={serviceRequestCamera}
          onClose={() => {
            setIsServiceRequestModalOpen(false);
            setServiceRequestCamera(null);
          }}
          onSuccess={() => {
            setServiceRequestSent(true);

            window.setTimeout(() => {
              setServiceRequestSent(false);
            }, 4000);
          }}
        />
      )}

    {/* SUCCESS TOAST */}
    {serviceRequestSent && (
      <Toast
        message="Service request sent successfully"
        variant="success"
        onClose={() => setServiceRequestSent(false)}
      />
    )}

    {disableModalTarget && (
      <DisableViewModal
        camera={disableModalTarget.camera}
        view={disableModalTarget.view}
        onClose={() => setDisableModalTarget(null)}
        onConfirm={handleConfirmDisable}
      />
    )}

    {toast && (
      <Toast
        message={toast.message}
        variant={toast.variant}
        onClose={() => setToast(null)}
      />
    )}

    {isExportModalOpen && (
      <ExportReportModal
        onClose={() => setIsExportModalOpen(false)}
        onConfirm={handleExportReport}
      />
    )}

    </>
  );

}
