// React
import { useContext } from 'react';

// External imports
import { Point as olPoint } from 'ol/geom';
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faArrowRotateRight } from '@fortawesome/pro-regular-svg-icons';

// Internal imports
import { ALL_ROADS_ZOOM, ll2g } from '../../../components/Map/helpers';
import { applyPinLocationUpdate } from '../../../components/Map/layers/Pins';
import RideFeature from '../../../components/Map/feature';
import { iconStyles, intersectionStyles, markerStyles } from '../../../components/Map/styles';
import { FieldSelect } from '../../../components/shared/FormField';
import IconButton from '../../../components/shared/IconButton';
import { TabContext } from '../../../shared/Tabs';
import { ROAD_PENDING } from '../../references';
import Landmarks from './Landmarks';
import { PIN_ICONS } from './icons';

const LANDMARK_CLASSES = ['D1', 'Y1', 'Y3', 'Y4'];

/* For the given point, reset all the candidate markers on the map with
 * updated text describing their distance from the pin
 */
function updateMap(map, point, subkey, visible=true) {
  const source = map.get('pins').getSource();
  source.remove(`${subkey} nearby intersections`);
  // A form that is closing can still render, after its pins and these markers were cleared
  if (!point.candidates || !map[subkey]) { return; }
  const points = point.candidates.concat(point.searched || []).concat(point.nearby.filter((feature) => feature.search));

  for (const candidate of points) {
    if (!['crossroads', 'intersections', 'landmarks'].includes(candidate.source) || candidate.isError) { continue; }

    // update feature styles's text
    let styles = intersectionStyles;
    if (candidate.class === 'S4') {
      styles = Object.assign({}, markerStyles);
      styles.static = styles.static.clone();
      styles.hover = styles.hover.map((style) => style.clone());
      let km = String(candidate.km_post);
      // some km values have three digits, so shrink the font so they're visible
      if (km.length > 2) {
        styles.static.getText().setFont('8px/1 BC Sans')
        styles.hover[0].getText().setFont('8px/1 BC Sans');
      }
      // display the digits vertically.
      km = km.split('').join('\n').replace(/\n\.\n/, '\n.');
      styles.static.getText().setText(km);
      styles.hover[0].getText().setText(km);
      styles.hover[1].getText().setText(candidate.phrase);
    } else if (LANDMARK_CLASSES.includes(candidate.class)) {
      styles = Object.assign({}, markerStyles);
      styles.static = styles.static.clone();
      styles.hover = styles.hover.map((style) => style.clone());
      styles.static.setImage(iconStyles[candidate.class]);
      styles.hover[0].setImage(iconStyles[candidate.class].clone());
      styles.hover[0].getImage().setOpacity(1);
      styles.hover[1].getText().setText(candidate.phrase);
    } else { // GeoBC intersections
      styles.static.clone();
      styles.hover = styles.hover.clone();
      styles.hover.getText().setText(candidate.phrase);
    }

    const feature = new RideFeature({
      styles,
      geometry: new olPoint(ll2g(candidate.coords)),
      name: `${subkey} nearby intersections`,
      subkey,
      type: 'reference location',
      isVisible: visible,
      noSelect: true,
      raw: candidate,
    });
    source.addFeature(feature);
  }
}

const ROAD_ERROR = 'Events cannot be created on non-Ministry roads or off of these roads. This event cannot be published until the pin is moved to a valid road.';
const LOOKUP_ERROR = 'The road under this pin could not be looked up. This event cannot be published until it is.';

// The start or end point: its road, the road's alias, and landmarks near it
export default function Point({ point, dispatch, goToFunc, subkey, map }) {
  /* Setup */
  const tab = useContext(TabContext);

  const hasError = point.name === 'error';
  const isPending = point.name === 'pending';

  // The saved alias may not be one of the road's, or the road's may repeat
  const aliases = [...new Set([...(point.aliases || []), point.alias])].filter(Boolean);

  updateMap(map, point, subkey, subkey === tab);

  /* Handlers */
  const retry = () => {
    const coordinate = ll2g(point.coords);
    const zoom = point.lookupZoom ?? ALL_ROADS_ZOOM;  // not known for an event that was saved first
    // A lookup that fails again puts its error on the point itself
    void applyPinLocationUpdate({ coordinate, map, zoom }, map[subkey], dispatch, coordinate);
  };

  /* Rendering */
  // Main Component
  return (
    <div className="location-point">
      <div className="location-road">
        { hasError
          ? <div className="error">
              <p className="ride-field-message ride-field-error" tabIndex={-1}>
                {point.lookupFailed ? LOOKUP_ERROR : ROAD_ERROR}
              </p>

              { point.lookupFailed &&
                <button type="button" className="event-text-link" onClick={retry}>
                  <FontAwesomeIcon icon={faArrowRotateRight} aria-hidden="true" />
                  Try again
                </button>
              }
            </div>

          : <h5 className={`location-road-name ${isPending ? 'pending' : ''}`} aria-live="polite">
              {isPending ? ROAD_PENDING : point.name}
            </h5>
        }

        <IconButton
          icon={PIN_ICONS[subkey]}
          label={`Center ${subkey} pin`}
          variant="small"
          className={`location-center ${subkey}`}
          onClick={() => goToFunc(point.coords)} />
      </div>

      { !hasError && <>
        <div className="location-alias">
          <label htmlFor={`${subkey}-alias`}>Alias:</label>

          <FieldSelect
            id={`${subkey}-alias`}
            name={`${subkey} alias`}
            className="location-alias-select"
            value={point.alias ?? ''}
            onChange={(e) => dispatch({ type: 'set alias', key: subkey, value: e.target.value })}>
            {aliases.map((alias) => <option key={alias}>{alias}</option>)}
            <option value="">None</option>
          </FieldSelect>
        </div>

        <Landmarks point={point} subkey={subkey} dispatch={dispatch} goToFunc={goToFunc} map={map} />
      </>}
    </div>
  );
}
