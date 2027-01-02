/* Lookups for the "Get data" debug panel: the sources RIDE uses, or could
 * check against, when it names and describes a point on the map.
 */
import * as turf from '@turf/turf';

import { API_HOST } from '../../env.js';
import { get } from '../../shared/helpers.js';
import { ll2bc } from './helpers.js';

const OPENMAPS_WFS = 'https://openmaps.gov.bc.ca/geo/wfs';
// the Ministry's own highway inventory (CHRIS), one line per highway and direction
export const RFI_LAYER = 'pub:WHSE_IMAGERY_AND_BASE_MAPS.MOT_ROAD_FEATURES_INVNTRY_SP';
// the layer the event form names the municipality from
const MUNICIPALITY_LAYER = 'pub:WHSE_LEGAL_ADMIN_BOUNDARIES.ABMS_MUNICIPALITIES_SP';

function wfsParams(typeNames, cql, count = 100) {
  return new URLSearchParams({
    service: 'WFS',
    version: '2.0.0',
    request: 'GetFeature',
    typeNames,
    outputFormat: 'application/json',
    count,
    srsName: 'EPSG:4326',
    cql_filter: cql,
  });
}

async function wfs(typeNames, cql, count) {
  const response = await fetch(`${OPENMAPS_WFS}?${wfsParams(typeNames, cql, count)}`, { mode: 'cors' });
  if (!response.ok) { throw new Error(`openmaps returned ${response.status}`); }
  return response.json();
}

// link to a feature's record on openmaps, e.g., for reporting a data error
export function openmapsRecordUrl(typeNames, cql) {
  return `${OPENMAPS_WFS}?${wfsParams(typeNames, cql)}`;
}

// Road lines near coords ([lon, lat]). GBA is called through the webapp, which
// holds the API key server-side and searches a radius around the point
export async function getITN(coords) {
  const [lon, lat] = coords;
  return get(`${API_HOST}/api/itn`, { lon, lat, count: 1000 }); // the endpoint's maximum
}

// Ministry road inventory lines within radius metres of coords ([lon, lat])
export function getRFI(coords, radius = 1000) {
  const [x, y] = ll2bc(coords);
  return wfs(RFI_LAYER, `DWITHIN(GEOMETRY, POINT(${x} ${y}), ${radius}, meters)`, 1000);
}

// the municipality coords ([lon, lat]) is in, as the event form finds it
export async function getMunicipalityName(coords) {
  const [x, y] = ll2bc(coords);
  const data = await wfs(MUNICIPALITY_LAYER, `INTERSECTS(SHAPE, POINT(${x} ${y}))`, 1);
  return data.features?.[0]?.properties?.ADMIN_AREA_ABBREVIATION || null;
}

export async function getTimezone(coords) {
  const [lng, lat] = coords;
  const data = await get(`${API_HOST}/api/timezone`, { lat, lng });
  return data?.timezone || null;
}

// geocoder intersections within 1 km, as the event form asks for them
async function getIntersections(coords) {
  const params = new URLSearchParams({
    point: coords.join(','),
    maxDistance: 1000,
    outputSRS: 4326,
    maxResults: 50,
    locationDescriptor: 'intersectionPoint',
    setBack: 0,
    brief: false,
    minDegree: 3,
    excludeUnits: false,
    onlyCivic: false,
  });
  const response = await fetch(`https://geocoder.api.gov.bc.ca/intersections/near.json?${params}`, { mode: 'cors' });
  if (!response.ok) { throw new Error(`geocoder returned ${response.status}`); }
  const data = await response.json();
  const point = turf.point(coords);
  return (data.features || [])
    .map((feature) => ({
      name: feature.properties.intersectionName,
      dist: turf.distance(point, feature.geometry.coordinates, { units: 'meters' }),
    }))
    .sort((a, b) => a.dist - b.dist);
}

/* What the event form describes locations from, nearest first: RIDE's
 * landmarks (within 10 km) and crossroads (within 5 km), and geocoder
 * intersections (within 1 km).  Each source is looked up on its own, so one
 * that fails doesn't hide the others: its list is empty and errors[source]
 * says why.
 */
export async function getReferences(coords, count = 10) {
  const [lon, lat] = coords;
  const sources = {
    landmarks: get(`${API_HOST}/api/landmarks`, { lat, lon }),
    crossroads: get(`${API_HOST}/api/crossroads`, { lat, lon }),
    intersections: getIntersections(coords),
  };
  const results = await Promise.allSettled(Object.values(sources));

  const references = { errors: {} };
  Object.keys(sources).forEach((source, ii) => {
    const { status, value, reason } = results[ii];
    references[source] = status === 'fulfilled' ? (value || []).slice(0, count) : [];
    if (status === 'rejected') { references.errors[source] = reason?.message || 'unknown error'; }
  });
  return references;
}

/* The service areas and districts that coords ([lon, lat]) are in, and whether
 * the user may start an event there: in one of their own service areas, or
 * anywhere as an approver.  boundaries: { serviceAreas, districts }, as they are
 * in the store.
 */
export function getArea(coords, boundaries, authContext) {
  const containing = (type) => Object.values(boundaries[type] || {})
    .filter(({ geometry }) => geometry && turf.booleanPointInPolygon(coords, geometry))
    .map(({ id, name, sortingOrder }) => ({ id, name, sortingOrder }));

  const boundariesLoaded = Object.keys(boundaries.serviceAreas || {}).length > 0;
  const serviceAreas = containing('serviceAreas');
  const yours = new Set((authContext?.service_areas || []).map(String));

  let canStart;
  if (authContext?.is_approver) {
    canStart = 'yes, as an approver';
  } else if (!boundariesLoaded) {
    canStart = 'unknown, as the boundaries have not loaded';
  } else if (serviceAreas.some(({ id }) => yours.has(String(id)))) {
    canStart = 'yes, it is in one of your service areas';
  } else if (!yours.size) {
    canStart = 'no, you have no service areas';
  } else {
    canStart = 'no, it is not in any of your service areas';
  }

  return { serviceAreas, districts: containing('districts'), canStart, boundariesLoaded };
}
