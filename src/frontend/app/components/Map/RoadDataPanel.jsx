import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faXmark } from '@fortawesome/pro-regular-svg-icons';
import * as turf from '@turf/turf';

import { getRoadName } from './helpers.js';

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
export function nearestLines(features = [], coords, count = 8) {
  const point = turf.point(coords);
  return features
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

// e.g., "3 ignored: local roads need zoom 14."
const ignoredNote = (skipped, more = false) => (
  `${skipped.length} ${more ? 'more ' : ''}ignored: ${[...new Set(skipped.map((s) => s.reason))].join('; ')}.`
);

/* Debug panel for "Get road data": shows which DRA segment RIDE picks at a
 * point and why it gets its name, the other segments it considered, and the
 * nearest ITN lines for comparison.
 */
export default function RoadDataPanel({ data, onClose }) {
  if (!data) { return null; }

  const { coords, side = 'right', dra, draError, itn, itnError } = data;
  const picked = dra?.candidates?.[0];

  return (
    <div className={`road-data-panel ${side}`}>
      <div className="road-data-header">
        <strong>Road data</strong>
        <span className="road-data-coords">{coords[1].toFixed(5)}, {coords[0].toFixed(5)}</span>
        <button type="button" className="road-data-close" onClick={onClose} aria-label="Close road data">
          <FontAwesomeIcon icon={faXmark} />
        </button>
      </div>

      <section>
        <h4>RIDE name</h4>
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
          <h4>DRA segments considered</h4>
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
          {dra.skipped?.length > 0 && (
            <p className="road-data-note">{ignoredNote(dra.skipped, true)}</p>
          )}
        </section>
      )}

      <section>
        <h4>ITN lines nearby</h4>
        {!itn && !itnError && <p>Loading ITN…</p>}
        {itnError && <p className="road-data-error">ITN lookup failed: {itnError}</p>}
        {itn && itn.length === 0 && <p>No ITN lines near this point.</p>}
        {itn?.length > 0 && (
          <table>
            <thead>
              <tr><th>ID</th><th>Name</th><th>Route</th><th>Type</th><th>Distance</th></tr>
            </thead>
            <tbody>
              {itn.map(({ properties: p, dist }) => (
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
        )}
      </section>
    </div>
  );
}
