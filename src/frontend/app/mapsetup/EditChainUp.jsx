// React
import { useContext, useEffect, useRef, useState } from 'react';

// External imports
import { useSelector } from 'react-redux';
import * as turf from '@turf/turf';
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faCircleCheck, faXmark } from '@fortawesome/pro-regular-svg-icons';

// Internal imports
import { AlertContext } from '../contexts';
import { g2ll, getDRA, ll2g } from '../components/Map/helpers.js';
import { getNearby } from '../events/forms/Location/helpers';
import { createChainUp, getChainUpRoute, updateChainUp } from '../shared/data/chainups';
import RIDEDropdown from '../components/shared/dropdown';
import RIDETextInput from '../components/shared/textinput';
import Spinner from '../components/shared/spinner';
import MapCallout, { placeCallout } from './MapCallout';
import SidePanel from './SidePanel';
import { selectAllServiceAreaBoundaries } from '../slices/serviceAreaBoundaries';
import { selectDistrictById } from '../slices/districts';

export const DIRECTIONS = {
  BOTH: 'Both Directions',
  NORTHBOUND: 'Northbound',
  SOUTHBOUND: 'Southbound',
  EASTBOUND: 'Eastbound',
  WESTBOUND: 'Westbound',
};

const DIRECTION_ITEMS = Object.entries(DIRECTIONS).map(([value, name]) => ({ value, name }));

// on-road sources only; municipality/place centroids would pull the pin off the highway
export const SNAP_SOURCES = new Set(['landmarks', 'crossroads', 'intersections']);

export const areaLabel = (area) => area ? `${area.sortingOrder} - ${area.name}` : '';

// highways by number, except ramps; other roads by full name
function roadNameOf(properties) {
  const routeNumber = properties.HIGHWAY_ROUTE_NUMBER?.split('+')[0];
  return routeNumber && properties.ROAD_CLASS !== 'ramp' ? `Highway ${routeNumber}` : properties.ROAD_NAME_FULL;
}

export function roadLabel(road) {
  if (!road) { return 'Custom location'; }
  // an alias that only repeats the name adds nothing
  return road.alias && road.alias !== road.name ? `${road.name} (${road.alias})` : road.name;
}

export function areaAt(boundaries, lnglat) {
  return Object.values(boundaries || {}).find((b) => b?.geometry && turf.booleanPointInPolygon(lnglat, b.geometry));
}

// feature without raw data is a new pin: create mode. showPanel false keeps just the
// landmarks tooltip, for the right-click preview before "Create chain-up" is chosen.
export default function EditChainUp({ map, feature, serviceAreas, callout, onClose, showPanel = true }) {
  const { setAlertContext } = useContext(AlertContext);
  const chainup = feature.get('raw');
  const creating = !chainup;
  const originalCoords = useRef(feature.getGeometry().getCoordinates());
  const lookup = useRef(0); // ignore nearby results from an earlier pin position
  const sideRef = useRef();
  sideRef.current = showPanel ? 'right' : 'left'; // the preview leaves the right to the menu

  const [ name, setName ] = useState(chainup?.name || '');
  const [ description, setDescription ] = useState(chainup?.description || '');
  const [ direction, setDirection ] = useState(DIRECTION_ITEMS.find((d) => d.value === chainup?.direction) || DIRECTION_ITEMS[0]);
  const [ road, setRoad ] = useState(); // undefined: loading, null: no road found
  const [ route, setRoute ] = useState(null);
  const [ pending, setPending ] = useState(new Set());
  const [ nearby, setNearby ] = useState({});
  const [ snap, setSnap ] = useState(creating ? 'Manually specified' : 'Current location');
  const [ saving, setSaving ] = useState(false);
  const [ submitted, setSubmitted ] = useState(false); // show errors after first save attempt
  const [ closing, setClosing ] = useState(null); // { result }, held while the panel leaves

  // service area follows the pin; district is its parent
  const [ areaId, setAreaId ] = useState(chainup?.area);
  const boundaries = useSelector(selectAllServiceAreaBoundaries);
  const boundariesRef = useRef();
  boundariesRef.current = boundaries;
  const area = serviceAreas.find((sa) => sa.id === areaId);
  const district = useSelector((state) => area && selectDistrictById(state, area.parent));

  // snap pin to nearest road, then load landmarks around it
  const locate = async (coords, snapPin = true) => {
    const current = ++lookup.current;
    setNearby({});
    setRoad(undefined);
    setPending(new Set(['road']));

    let found;
    try {
      found = await getDRA(coords, null, map);
    } catch {
      if (current !== lookup.current) { return; }
      setPending(new Set());
      setRoad(null);
      placeCallout(map, callout, coords, sideRef.current); // follow the pin where it was left
      setAlertContext({ message: 'The road could not be checked. Try again.' });
      return;
    }
    if (current !== lookup.current) { return; }
    const { properties, closest } = found;
    if (snapPin && closest) { coords = ll2g(closest.geometry.coordinates); }
    feature.getGeometry().setCoordinates(coords);
    placeCallout(map, callout, coords, sideRef.current);

    const lnglat = g2ll(coords);
    const containing = areaAt(boundariesRef.current, lnglat);
    if (containing) { setAreaId(containing.id); } // outside all areas: keep last

    // route comes from geometry on the backend, same lookup as create
    setRoute(null);
    if (creating) {
      setPending(new Set(['route']));
      getChainUpRoute(lnglat)
        .then((found) => { if (current === lookup.current) { setRoute(found); } })
        .catch(() => {}) // 400: nothing nearby
        .finally(() => {
          if (current !== lookup.current) { return; }
          setPending((prev) => { const next = new Set(prev); next.delete('route'); return next; });
        });
    } else {
      setPending(new Set());
    }
    if (!properties) { setRoad(null); return; }

    const roadName = roadNameOf(properties);
    const alias = [properties.ROAD_NAME_FULL, properties.ROAD_NAME_ALIAS1].find((n) => n && n !== roadName);
    setRoad({ name: roadName, alias });

    getNearby('set start', { ...properties, name: roadName, coords: g2ll(coords) }, (action) => {
      if (current !== lookup.current) { return; }
      if (action.type === 'add to pending') {
        setPending((prev) => new Set(prev).add(action.value));
      } else if (action.type === 'add candidates') {
        setNearby((prev) => ({ ...prev, [action.source]: action.value }));
        setPending((prev) => { const next = new Set(prev); next.delete(action.source); return next; });
      }
    });
  };

  useEffect(() => {
    if (callout.getPosition()) { placeCallout(map, callout, callout.getPosition(), sideRef.current); }
  }, [showPanel]);

  useEffect(() => {
    feature.set('canDrag', true);
    feature.dragEnd = (coords) => { setSnap('Manually specified'); void locate(coords); };
    void locate(originalCoords.current, creating); // edit keeps the saved spot

    const lookups = lookup;
    return () => {
      lookups.current++; // drop lookups still in flight
      callout.setPosition(undefined);
      feature.set('canDrag', false);
      delete feature.dragEnd;
    };
  }, [feature]);

  const candidates = Object.values(nearby).flat()
    .filter((c) => !c.isError)
    .sort((a, b) => a.distance - b.distance);
  const snapItems = candidates
    .filter((c) => SNAP_SOURCES.has(c.source))
    .map((c) => ({ name: c.phrase, candidate: c }));

  // the pin is done at once; the form stays until the panel has left
  const close = (result) => {
    lookup.current++;
    callout.setPosition(undefined);
    feature.set('canDrag', false);
    delete feature.dragEnd;
    setClosing({ result });
  };

  const cancel = () => {
    feature.getGeometry().setCoordinates(originalCoords.current);
    close(null);
  };

  const errors = {};
  if (!name.trim()) { errors.name = 'Name is required'; }
  if (!description.trim()) { errors.description = 'Detailed location is required'; }
  if (creating && !route) { errors.location = 'Current location is not a valid Ministry road for chain-ups'; }
  const shown = submitted ? errors : {};

  const save = () => {
    setSubmitted(true);
    if (Object.keys(errors).length) { return; }

    setSaving(true);

    // backend re-snaps line and route whenever primary_point is sent; only send it on a move
    const coords = feature.getGeometry().getCoordinates();
    const moved = creating || coords.some((c, i) => c !== originalCoords.current[i]);
    const data = {
      name: name.trim(),
      description: description.trim(),
      direction: direction.value,
      area: areaId,
      ...(moved && { primary_point: { type: 'Point', coordinates: g2ll(coords) } }),
    };
    const request = creating ? createChainUp(data) : updateChainUp(chainup.uuid, data);

    request.then((saved) => {
      setAlertContext({ message: `Chain-up successfully ${creating ? 'created' : 'updated'}`, type: 'success' });
      close(saved);
    }).catch((err) => {
      setAlertContext({ message: err.message || `Could not ${creating ? 'create' : 'update'} chain-up` });
      setSaving(false);
    });
  };

  const tooltip = (
    <MapCallout
      overlay={callout}
      title={roadLabel(road)}
      lines={[...new Set(candidates.map((c) => c.phrase))].slice(0, 5)}
      loading={pending.size > 0} />
  );

  if (!showPanel) { return tooltip; }

  const footer = <>
    <button
      type='button'
      className='primary'
      disabled={saving || pending.size > 0 || !!closing}
      onClick={save}>
      <FontAwesomeIcon icon={faCircleCheck} /> {creating ? 'Create' : 'Update'}
    </button>
    <button type='button' className='plain' disabled={saving || !!closing} onClick={cancel}>
      <FontAwesomeIcon icon={faXmark} /> Cancel
    </button>
  </>;

  return (
    <>
      <SidePanel
        title={`${creating ? 'Create' : 'Edit'} chain-up`}
        footer={footer}
        open={!closing}
        onClosed={() => onClose(closing?.result || null)}>

        <section className='card'>
          <h3>Details</h3>

          <dl className='facts'>
            <div>
              <dt>District</dt>
              <dd>{areaLabel(district)}</dd>
            </div>
            <div>
              <dt>Service Area</dt>
              <dd>{areaLabel(area)}</dd>
            </div>
            { !creating &&
              <div>
                <dt>Active chain-up</dt>
                <dd>No</dd>
              </div>
            }
          </dl>

          <div className='field'>
            <span className='field-label'>Direction</span>
            <RIDEDropdown label={''} items={DIRECTION_ITEMS} handler={setDirection} value={direction} />
          </div>

          <RIDETextInput
            label='Name'
            extraClasses='field'
            value={name}
            handler={setName}
            maxLength={90}
            error={shown.name} />

          <RIDETextInput
            label='Detailed location'
            extraClasses='field'
            value={description}
            handler={setDescription}
            maxLength={255}
            error={shown.description} />
        </section>

        <section className='card'>
          <h3>Location</h3>

          <div className={`field ${shown.location ? 'invalid' : ''}`}>
            <span className='field-label'>Snap to</span>
            { pending.size > 0
              ? <div className='loading-select'>{snap}<Spinner size='sm' label='' /></div>
              : <RIDEDropdown
                  label={''}
                  items={snapItems}
                  handler={(item) => {
                    // drop the distance from the label
                    setSnap(item.name.replace(/^(At |.+? of )/, ''));
                    void locate(ll2g(item.candidate.coords));
                  }}
                  value={snap} />
            }
            { shown.location && <p className='field-error'>{shown.location}</p> }
          </div>
        </section>
      </SidePanel>

      {tooltip}
    </>
  );
}
