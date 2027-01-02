// React
import { use, useCallback, useRef, useState } from 'react';

// Redux
import { useSelector } from 'react-redux';

// OpenLayers
import { Feature } from 'ol';
import { Point } from 'ol/geom';

// Internal imports
import { AuthContext, DebuggingContext } from '../../contexts';
import { selectAllDistrictBoundaries } from '../../slices/districtBoundaries';
import { selectAllServiceAreaBoundaries } from '../../slices/serviceAreaBoundaries';
import { g2ll, getDRA } from './helpers';
import { nearestLines, truncation } from './RoadDataPanel';
import { getArea, getITN, getMunicipalityName, getReferences, getRFI, getTimezone } from './roadData';
import { clickedPointStyle, lineStyle2 } from './styles';

// the features on the map's debug layer that go with the popup
const MARKS = 'road data';

const getMessage = (error) => error.message || 'unknown error';

/* "Get data" of debug mode: the DRA segment RIDE picks at a point, with ITN and the
 * Ministry road inventory for comparison, the area the point is in, and the
 * landmarks and crossroads RIDE describes locations from.  roadData is for the
 * map's RoadDataPanel, and null while it is closed.  Handlers bound once to the
 * map can keep both functions: they read the current boundaries and user.
 */
export default function useRoadData(map) {
  const [ roadData, setRoadData ] = useState(null);
  const requestRef = useRef(); // ignores responses to an earlier lookup

  const debuggingIsOn = use(DebuggingContext);
  const { authContext } = use(AuthContext);
  const serviceAreas = useSelector(selectAllServiceAreaBoundaries);
  const districts = useSelector(selectAllDistrictBoundaries);
  const currentRef = useRef();
  currentRef.current = { authContext, boundaries: { serviceAreas, districts } };

  const showRoadData = useCallback((coordinate) => {
    const coords = g2ll(coordinate);
    const request = {};
    requestRef.current = request;
    const update = (values) => {
      if (requestRef.current === request) { setRoadData((data) => ({ ...data, ...values })); }
    };
    const { authContext, boundaries } = currentRef.current;
    setRoadData({ coords, area: getArea(coords, boundaries, authContext) });

    // mark where the user clicked; distances in the panel are measured from here
    const debugSource = map.get('debug').getSource();
    debugSource.remove(MARKS);
    const marker = new Feature({ geometry: new Point(coordinate), name: MARKS });
    marker.setStyle(clickedPointStyle);
    debugSource.addFeature(marker);

    getDRA(coordinate, null, map)
      .then((dra) => {
        update({ dra });
        const picked = dra.candidates?.[0];
        if (picked && requestRef.current === request) {
          picked.debugLine.setStyle(lineStyle2);
          picked.debugLine.set('name', MARKS); // not one that the next lookup for a pin removes
          debugSource.addFeature(picked.debugLine);
        }
      })
      .catch((error) => update({ draError: getMessage(error) }));

    getITN(coords)
      .then((data) => {
        console.log('ITN data', data); // every line GBA returned, with all fields
        update({ itn: nearestLines(data?.features, coords, 1000), itnTruncated: truncation(data) });
      })
      .catch((error) => update({ itnError: getMessage(error) }));

    getRFI(coords)
      .then((data) => update({ rfi: nearestLines(data?.features, coords, 1000), rfiTruncated: truncation(data) }))
      .catch((error) => update({ rfiError: getMessage(error) }));

    getMunicipalityName(coords)
      .then((municipality) => update({ municipality: municipality || 'none' }))
      .catch((error) => update({ municipality: `lookup failed: ${getMessage(error)}` }));

    getTimezone(coords)
      .then((timezone) => update({ timezone: timezone || 'none' }))
      .catch((error) => update({ timezone: `lookup failed: ${getMessage(error)}` }));

    getReferences(coords)
      .then((references) => update({ references }))
      .catch((error) => update({ referencesError: getMessage(error) }));
  }, [map]);

  const closeRoadData = useCallback(() => {
    requestRef.current = null;
    setRoadData(null);
    map?.get('debug').getSource().remove(MARKS);
  }, [map]);

  // hidden while debug mode is off, as its marks on the map are
  return { roadData: debuggingIsOn ? roadData : null, showRoadData, closeRoadData };
}
