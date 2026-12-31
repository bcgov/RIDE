import { ENVIRONMENT } from '../env.js';

const DRIVEBC_HOSTS = { dev: 'dev.drivebc.ca', test: 'tst.drivebc.ca' };

// Each environment links to its own DriveBC; anything else to production
export const driveBCCameraUrl = (webcamId) =>
  `https://${DRIVEBC_HOSTS[ENVIRONMENT] || 'www.drivebc.ca'}/cameras/${webcamId}`;

const NON_FUNCTIONAL_AFTER_MS = 24 * 60 * 60 * 1000; // 24 hours

// 'NORTHWEST' -> 'Northwest'; empty for a missing value
export function orientationLabel(orientation) {
  if (!orientation) return '';
  return orientation.charAt(0).toUpperCase() + orientation.slice(1).toLowerCase();
}

export const isCameraDelayed = (camera) =>
  (camera.views || []).some((view) => view.status === 'delayed');

export const isCameraNonFunctional = (camera, now = Date.now()) =>
  (camera.views || []).some(
    (view) =>
      view.status === 'delayed' &&
      now - new Date(view.last_update_modified).getTime() > NON_FUNCTIONAL_AFTER_MS
  );

// Every camera has an empty, switched-off view for each direction it doesn't use
export const usedViews = (camera) => (camera.views || []).filter((view) => view.image_url);

export const isCameraVisible = (camera) =>
  camera.visible !== false && usedViews(camera).some((view) => view.is_on);

// At least one view is hidden, so a camera with views both on and off is visible and hidden
export const isCameraHidden = (camera) =>
  !isCameraVisible(camera) || usedViews(camera).some((view) => !view.is_on);

export const regionName = (camera) => camera.region?.name || 'Unassigned';
export const roadName = (camera) => camera.road?.name || 'Other';

const compareNames = (a, b) =>
  a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });

// Regions in the order set in Manage settings, then by ID; cameras without a region last
const compareRegions = (a, b) =>
  !a.region - !b.region ||
  (a.region?.display_order ?? 0) - (b.region?.display_order ?? 0) ||
  (a.region?.id ?? 0) - (b.region?.id ?? 0);

const compareCameras = (a, b) =>
  compareRegions(a, b) ||
  !a.road - !b.road ||
  compareNames(roadName(a), roadName(b)) ||
  (a.display_order ?? Infinity) - (b.display_order ?? Infinity) ||
  compareNames(a.title || '', b.title || '');

// [{ region, roads: [{ road, cameras }] }], in display order
export function groupCameras(cameras) {
  const regions = [];

  [...cameras].sort(compareCameras).forEach((camera) => {
    let region = regions.at(-1);
    if (region?.region !== regionName(camera)) {
      region = { region: regionName(camera), roads: [] };
      regions.push(region);
    }

    let road = region.roads.at(-1);
    if (road?.road !== roadName(camera)) {
      road = { road: roadName(camera), cameras: [] };
      region.roads.push(road);
    }

    road.cameras.push(camera);
  });

  return regions;
}
