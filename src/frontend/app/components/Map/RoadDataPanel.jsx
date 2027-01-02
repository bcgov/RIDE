import { useEffect, useRef } from 'react';

import { faXmark } from '@fortawesome/pro-regular-svg-icons';
import * as turf from '@turf/turf';

import { getMotion, getRoadName, ll2g } from './helpers.js';
import { transform_road_abbreviations } from '../shared/helper.js';
import IconButton from '../shared/IconButton';
import { openmapsRecordUrl, RFI_LAYER } from './roadData.js';

import './RoadDataPanel.scss';

const DRA_WFS = 'https://openmaps.gov.bc.ca/geo/wfs';
const DRA_LAYER = 'pub:WHSE_BASEMAPPING.DRA_DGTL_ROAD_ATLAS_MPAR_SP';

// link to one DRA segment's record on openmaps, e.g., for reporting a data error
export function draRecordUrl(lineId) {
  return `${DRA_WFS}?${new URLSearchParams({
    service: 'WFS',
    version: '2.0.0',
    request: 'GetFeature',
    typeNames: DRA_LAYER,
    outputFormat: 'application/json',
    cql_filter: `DIGITAL_ROAD_ATLAS_LINE_ID=${lineId}`,
  })}`;
}

// why getRoadName gives the name it does
export function explainRoadName(properties) {
  const route = properties?.HIGHWAY_ROUTE_NUMBER;
  if (route && properties.ROAD_CLASS === 'ramp') {
    return `HIGHWAY_ROUTE_NUMBER is ${route}, but ramps are named by ROAD_NAME_FULL`;
  }
  if (route) {
    return route.includes('+')
      ? `HIGHWAY_ROUTE_NUMBER is ${route}; RIDE uses the first route`
      : `HIGHWAY_ROUTE_NUMBER is ${route}`;
  }
  return 'HIGHWAY_ROUTE_NUMBER is empty, so RIDE uses ROAD_NAME_FULL';
}

/* The `count` GeoJSON line features nearest to coords ([lon, lat]), nearest
 * first, each as { properties, dist } with dist in metres.  ITN coordinates
 * carry a third (elevation) value, which is dropped.
 */
export function nearestLines(features, coords, count = 8) {
  const point = turf.point(coords);
  return (features ?? [])
    .map((feature) => {
      const geometry = feature.geometry || {};
      const lines = geometry.type === 'MultiLineString' ? geometry.coordinates : [geometry.coordinates || []];
      const distances = lines
        .filter((line) => line.length > 1)
        .map((line) => turf.pointToLineDistance(
          point, turf.lineString(line.map(([lon, lat]) => [lon, lat])), { units: 'meters' }
        ));
      return { properties: feature.properties, dist: Math.min(...distances) };
    })
    .filter(({ dist }) => Number.isFinite(dist))
    .sort((a, b) => a.dist - b.dist)
    .slice(0, count);
}

const aliasesOf = (p) => [p.ROAD_NAME_ALIAS1, p.ROAD_NAME_ALIAS2, p.ROAD_NAME_ALIAS3, p.ROAD_NAME_ALIAS4]
  .filter(Boolean).join(', ');

const metres = (dist) => `${Math.round(dist)} m`;

// a line this close to the point is taken to be the same road as the DRA segment
const SAME_ROAD = 50; // metres

// route designations, number and letter, so 97A doesn't match 97: a DRA
// segment's first route (as getRoadName uses), an ITN line's routes, and a
// Ministry road inventory line's HIGHWAY_NUMBER (e.g. H97A, with a trailing R
// for the reverse direction, as in H7R; empty for side roads)
const route = (value) => {
  const match = /^(\d+)([A-Z]?)$/.exec(String(value ?? '').trim().toUpperCase());
  return match ? `${Number(match[1])}${match[2]}` : null; // Number drops leading zeros
};
const draRoute = (p) => route(p?.HIGHWAY_ROUTE_NUMBER?.split('+')[0]);
const itnRoutes = (p) => [p?.HIGHWAY_ROUTE_1, p?.HIGHWAY_ROUTE_2, p?.HIGHWAY_ROUTE_3].map(route).filter(Boolean);
const rfiRoutes = (p) => [route(/^H(\d+[A-QS-Z]?)R?$/.exec(p?.HIGHWAY_NUMBER ?? '')?.[1])].filter(Boolean);

// when a WFS lookup returned fewer features than matched, as
// { matched, returned }, so the panel can say nearer lines may be missing
export function truncation(data) {
  const matched = data?.numberMatched ?? data?.totalFeatures;
  const returned = data?.numberReturned ?? data?.features?.length;
  return Number.isFinite(matched) && Number.isFinite(returned) && matched > returned
    ? { matched, returned }
    : null;
}

const truncatedNote = (truncated, source) => truncated && (
  <p className="road-data-warning">
    {source} returned {truncated.returned} of {truncated.matched} lines in range, in no particular order, so
    nearer lines and the route checks may be missing some.
  </p>
);

/* Whether a source's lines near the point (nearest first, from nearestLines)
 * agree with the route number of the DRA segment RIDE picked, as
 * { warning, text }, or null when there's nothing to say.  routesOf gives a
 * line's route numbers; range is how far the source was searched.
 */
export function compareRoutes(picked, lines, routesOf, source, range) {
  if (!picked || !lines) { return null; }

  const number = draRoute(picked.properties);
  if (number) {
    const match = lines.find(({ properties }) => routesOf(properties).includes(number));
    if (!match) {
      return { warning: true, text: `DRA has Highway ${number} here, but ${source} has no Route ${number} line within ${range}.` };
    }
    if (match.dist > SAME_ROAD) {
      return { warning: true, text: `DRA has Highway ${number} here, but the nearest Route ${number} line in ${source} is ${metres(match.dist)} away.` };
    }
    const Source = source.charAt(0).toUpperCase() + source.slice(1);
    return { warning: false, text: `${Source} agrees: Route ${number} is ${metres(match.dist)} away.` };
  }

  const highway = lines.find(({ properties, dist }) => routesOf(properties).length && dist <= SAME_ROAD);
  if (highway) {
    const routes = routesOf(highway.properties).join(', ');
    return { warning: true, text: `DRA has no route number here, but ${source} has Route ${routes} ${metres(highway.dist)} away.` };
  }
  return null;
}

/* Whether the event form would offer a landmark as a nearby reference for a
 * point on a highway with route numbers routes (see getLandmarks in
 * events/forms/Location); only asked when the road has a route number.
 */
export function landmarkUse(landmark, routes) {
  if (landmark.landmark_type === 'G6' && landmark.description?.toLowerCase() === 'fsr') { return 'no: unnamed FSR'; }

  const highways = (landmark.segment?.highways || []).map((highway) => highway.full_name);
  if (!routes.split('+').some((route) => highways.includes(route))) {
    return `no: on Highway ${highways.join(', ') || '(none)'}`;
  }
  return 'yes';
}

// whether the event form would offer a geocoder intersection, which must name
// the road (getIntersections matches the location name, with road
// abbreviations expanded as Pins.jsx does, without its last word)
export function intersectionUse(name, rideName) {
  const road = (transform_road_abbreviations(rideName) || '').split(' ').slice(0, -1).join(' ');
  return name.includes(road) ? 'yes' : `no: doesn't include "${road}"`;
}

// the same for a crossroad, which must be on the road RIDE named (getCrossroads)
export function crossroadUse(crossroad, rideName) {
  const name = transform_road_abbreviations(rideName);
  return crossroad.route === name ? 'yes' : `no: on ${crossroad.route}, not ${name || 'an unnamed road'}`;
}

const areaNames = (areas, numbered) => (areas || [])
  .map((area) => (numbered ? `${area.sortingOrder} - ${area.name}` : area.name))
  .join(', ') || 'none';

// e.g., "3 ignored: local roads need zoom 14."
const ignoredNote = (skipped, more = false) => (
  `${skipped.length} ${more ? 'more ' : ''}ignored: ${[...new Set(skipped.map((s) => s.reason))].join('; ')}.`
);

// less of the map than this beside the panel, and the point goes under it, in the middle
const MIN_FREE_WIDTH = 120; // pixels

/* Debug panel for "Get data": shows the area a point is in, which DRA
 * segment RIDE picks there and why it gets its name, the other segments it
 * considered, the nearest ITN and Ministry road inventory lines for
 * comparison, and the landmarks and crossroads the event form describes
 * locations from.  It opens with the point in the middle of the map beside it.
 */
export default function RoadDataPanel({ data, map, onClose }) {
  const panelRef = useRef();
  const coords = data?.coords;

  useEffect(() => {
    if (!coords) { return; }

    const view = map.getView();
    const [x, y] = ll2g(coords);
    const freeWidth = panelRef.current.offsetLeft;
    const shift = freeWidth < MIN_FREE_WIDTH ? 0 : (map.getSize()[0] - freeWidth) / 2;
    view.animate({ center: [x + shift * view.getResolution(), y], duration: getMotion(300) });
  }, [map, coords]);

  if (!data) { return null; }

  const {
    area, municipality, timezone,
    dra, draError, itn, itnError, itnTruncated, rfi, rfiError, rfiTruncated, references, referencesError,
  } = data;
  const picked = dra?.candidates?.[0];
  const rideName = picked ? getRoadName(picked.properties) : null;
  const routes = picked?.properties.HIGHWAY_ROUTE_NUMBER;
  const { landmarks = [], crossroads = [], intersections = [], errors = {} } = references || {};
  const sourceError = (source) => errors[source] && (
    <p className="road-data-error">{source[0].toUpperCase() + source.slice(1)} lookup failed: {errors[source]}</p>
  );
  const itnCheck = compareRoutes(picked, itn, itnRoutes, 'ITN', '400 m');
  const inventory = compareRoutes(picked, rfi, rfiRoutes, 'the inventory', '1 km');

  return (
    <section ref={panelRef} className="road-data-panel" aria-labelledby="road-data-title">
      <div className="road-data-head">
        <h2 id="road-data-title">Road data</h2>
        <span className="road-data-coords">{coords[1].toFixed(5)}, {coords[0].toFixed(5)}</span>
        <IconButton icon={faXmark} label="Close road data" tooltip="Close" onClick={onClose} />
      </div>

      <div className="road-data-body">
        <section>
          <h3>Area</h3>
          <table className="road-data-facts">
            <tbody>
              <tr>
                <th>Service area</th>
                <td>{area?.boundariesLoaded ? areaNames(area.serviceAreas, true) : 'boundaries not loaded'}</td>
              </tr>
              <tr>
                <th>District</th>
                <td>{area?.boundariesLoaded ? areaNames(area.districts) : 'boundaries not loaded'}</td>
              </tr>
              <tr><th>Can start an event here</th><td>{area?.canStart}</td></tr>
              <tr><th>Municipality</th><td>{municipality ?? 'loading…'}</td></tr>
              <tr><th>Time zone</th><td>{timezone ?? 'loading…'}</td></tr>
            </tbody>
          </table>
        </section>

        <section>
          <h3>RIDE name</h3>
          {!dra && !draError && <p>Loading DRA…</p>}
          {draError && <p className="road-data-error">DRA lookup failed: {draError}</p>}
          {dra && !picked && (
            <p>
              No usable DRA road near this point.
              {dra.skipped?.length > 0 && ` ${ignoredNote(dra.skipped)}`}
            </p>
          )}
          {picked && (
            <p>
              <span className="road-data-name">{getRoadName(picked.properties) || '(no name)'}</span>
              {' '}from DRA segment{' '}
              <a href={draRecordUrl(picked.properties.DIGITAL_ROAD_ATLAS_LINE_ID)} target="_blank" rel="noreferrer">
                {picked.properties.DIGITAL_ROAD_ATLAS_LINE_ID}
              </a>
              {' '}({picked.properties.ROAD_NAME_FULL || 'unnamed'}): {explainRoadName(picked.properties)}.
            </p>
          )}
        </section>

        {dra?.candidates?.length > 0 && (
          <section>
            <h3>DRA segments considered</h3>
            <div className="road-data-scroll">
              <table>
                <thead>
                  <tr><th>ID</th><th>Name</th><th>Route</th><th>Class</th><th>Aliases</th><th>Distance</th></tr>
                </thead>
                <tbody>
                  {dra.candidates.map(({ properties: p, dist }, ii) => (
                    <tr key={p.DIGITAL_ROAD_ATLAS_LINE_ID} className={ii === 0 ? 'picked' : ''}>
                      <td>
                        <a href={draRecordUrl(p.DIGITAL_ROAD_ATLAS_LINE_ID)} target="_blank" rel="noreferrer">
                          {p.DIGITAL_ROAD_ATLAS_LINE_ID}
                        </a>
                      </td>
                      <td>{p.ROAD_NAME_FULL}</td>
                      <td>{p.HIGHWAY_ROUTE_NUMBER}</td>
                      <td>{p.ROAD_CLASS}</td>
                      <td>{aliasesOf(p)}</td>
                      <td>{metres(dist)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {dra.skipped?.length > 0 && (
              <p className="road-data-note">{ignoredNote(dra.skipped, true)}</p>
            )}
          </section>
        )}

        <section>
          <h3>ITN lines nearby</h3>
          {!itn && !itnError && <p>Loading ITN…</p>}
          {itnError && <p className="road-data-error">ITN lookup failed: {itnError}</p>}
          {truncatedNote(itnTruncated, 'ITN')}
          {itnCheck && <p className={itnCheck.warning ? 'road-data-warning' : 'road-data-note'}>{itnCheck.text}</p>}
          {itn?.length === 0 && <p>No ITN lines near this point.</p>}
          {itn?.length > 0 && (
            <div className="road-data-scroll">
              <table>
                <thead>
                  <tr><th>ID</th><th>Name</th><th>Route</th><th>Type</th><th>Distance</th></tr>
                </thead>
                <tbody>
                  {itn.slice(0, 8).map(({ properties: p, dist }) => (
                    <tr key={p.TRANSPORT_LINE_ID}>
                      <td>{p.TRANSPORT_LINE_ID}</td>
                      <td>{p.STRUCTURED_NAME_1}</td>
                      <td>{[p.HIGHWAY_ROUTE_1, p.HIGHWAY_ROUTE_2, p.HIGHWAY_ROUTE_3].filter(Boolean).join(', ')}</td>
                      <td>{p.TRANSPORT_LINE_TYPE}</td>
                      <td>{metres(dist)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>

        <section>
          <h3>Ministry road inventory</h3>
          {!rfi && !rfiError && <p>Loading road inventory…</p>}
          {rfiError && <p className="road-data-error">Road inventory lookup failed: {rfiError}</p>}
          {truncatedNote(rfiTruncated, 'The inventory')}
          {inventory && (
            <p className={inventory.warning ? 'road-data-warning' : 'road-data-note'}>{inventory.text}</p>
          )}
          {rfi?.length === 0 && <p>No inventory lines within 1 km.</p>}
          {rfi?.length > 0 && (
            <div className="road-data-scroll">
              <table>
                <thead>
                  <tr><th>Name</th><th>Description</th><th>Highway</th><th>Direction</th><th>Distance</th></tr>
                </thead>
                <tbody>
                  {rfi.slice(0, 8).map(({ properties: p, dist }) => (
                    <tr key={p.ROAD_FEATURE_INVNTRY_ID}>
                      <td>
                        <a
                          href={openmapsRecordUrl(RFI_LAYER, `ROAD_FEATURE_INVNTRY_ID=${p.ROAD_FEATURE_INVNTRY_ID}`)}
                          target="_blank"
                          rel="noreferrer"
                        >
                          {p.RFI_HIGHWAY_NAME}
                        </a>
                      </td>
                      <td>{p.RFI_HIGHWAY_DESCRIPTION}</td>
                      <td>{p.HIGHWAY_NUMBER}</td>
                      <td>{p.RFI_HIGHWAY_DIRECTION}</td>
                      <td>{metres(dist)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>

        <section>
          <h3>Location references</h3>
          {!references && !referencesError && <p>Loading landmarks and crossroads…</p>}
          {referencesError && <p className="road-data-error">Lookup failed: {referencesError}</p>}
          {references && !dra && !draError && <p>Waiting for DRA…</p>}
          {references && (draError || (dra && !picked)) && (
            <p className="road-data-note">
              No DRA road was picked here, so the event form offers no location references.
            </p>
          )}
          {references && picked && (
            <>
              {!routes && (
                <p className="road-data-note">
                  {rideName || 'This road'} has no route number, so the event form offers geocoder intersections
                  on it instead of landmarks.
                </p>
              )}
              {!routes && sourceError('intersections')}
              {!routes && !errors.intersections && intersections.length === 0 && <p>No geocoder intersections within 1 km.</p>}
              {!routes && intersections.length > 0 && (
                <div className="road-data-scroll">
                  <table>
                    <thead>
                      <tr><th>Intersection</th><th>Distance</th><th>Offered</th></tr>
                    </thead>
                    <tbody>
                      {intersections.map(({ name, dist }) => (
                        <tr key={`${name}-${Math.round(dist)}`}>
                          <td>{name}</td>
                          <td>{metres(dist)}</td>
                          <td>{intersectionUse(name, rideName)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              {routes && sourceError('landmarks')}
              {routes && !errors.landmarks && landmarks.length === 0 && <p>No landmarks within 10 km.</p>}
              {routes && landmarks.length > 0 && (
                <div className="road-data-scroll">
                  <table>
                    <thead>
                      <tr><th>Landmark</th><th>Type</th><th>Highway</th><th>Distance</th><th>Offered</th></tr>
                    </thead>
                    <tbody>
                      {landmarks.map((landmark) => (
                        <tr key={landmark.id}>
                          <td>{landmark.description}</td>
                          <td>{landmark.landmark_type}</td>
                          <td>{(landmark.segment?.highways || []).map((highway) => highway.full_name).join(', ')}</td>
                          <td>{metres(landmark.distance)}</td>
                          <td>{landmarkUse(landmark, routes)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              {sourceError('crossroads')}
              {!errors.crossroads && crossroads.length === 0 && <p>No crossroads within 5 km.</p>}
              {crossroads.length > 0 && (
                <div className="road-data-scroll">
                  <table>
                    <thead>
                      <tr><th>Crossroad</th><th>Route</th><th>Distance</th><th>Offered</th></tr>
                    </thead>
                    <tbody>
                      {crossroads.map((crossroad) => (
                        <tr key={crossroad.id}>
                          <td>{crossroad.label}</td>
                          <td>{crossroad.route}</td>
                          <td>{metres(crossroad.distance)}</td>
                          <td>{crossroadUse(crossroad, rideName)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              <p className="road-data-note">
                Distances are straight-line. The event form also drops a reference whose driving distance is more
                than twice that, as it's probably on a parallel road.
              </p>
            </>
          )}
        </section>
      </div>
    </section>
  );
}
