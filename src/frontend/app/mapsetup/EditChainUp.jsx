// React
import { useContext, useEffect, useRef, useState } from 'react';

// External imports
import { useSelector } from 'react-redux';
import * as turf from '@turf/turf';
import { faCircleCheck, faXmark } from '@fortawesome/pro-regular-svg-icons';

// Internal imports
import { AlertContext } from '../contexts';
import { g2ll, getDRA, getRoadName, getRoadNames, ll2g } from '../components/Map/helpers.js';
import { transform_road_abbreviations } from '../components/shared/helper';
import { getNearby } from '../events/forms/Location/helpers';
import { createChainUp, getChainUpRoute, updateChainUp } from '../shared/data/chainups';
import { NotFoundError, getAliases } from '../shared/helpers';
import Button from '../components/shared/Button';
import RIDEDropdown from '../components/shared/dropdown';
import FormCard from '../components/shared/FormCard';
import PanelShell from '../components/shared/PanelShell';
import RIDETextInput from '../components/shared/textinput';
import Spinner from '../components/shared/spinner';
import { placeCallout } from './MapCallout';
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
const SNAP_SOURCES = new Set(['landmarks', 'crossroads', 'intersections']);

export const areaLabel = (area) => area ? `${area.sortingOrder} - ${area.name}` : '';

export function roadLabel(road) {
  if (!road) { return 'Custom location'; }
  return road.alias ? `${road.name} (${road.alias})` : road.name;
}

function areaAt(boundaries, lnglat) {
  return Object.values(boundaries || {}).find((b) => b?.geometry && turf.booleanPointInPolygon(lnglat, b.geometry));
}

function getPin(feature) {
  const chainup = feature?.get('raw');
  return {
    feature,
    snap: chainup ? 'Current location' : 'Manually specified',
    at: null, // where it was last placed
    areaId: chainup?.area, // follows it
    road: undefined, // undefined: loading, null: no road found
    route: null,
    nearby: {},
    pending: new Set(), // lookups on their way
  };
}

const without = (set, value) => new Set([...set].filter((item) => item !== value));

// The pin of the chain-up being created or edited: lets it be dragged, snaps it to the road
// and looks up what is around it, with the callout beside it.
//   feature: a new pin has no raw data; null when there is none
// Returns { snap, areaId, road, route, isPending, candidates, moveTo }
//   candidates: the landmarks and roads around it, nearest first
//   moveTo(coords, snap, snapPin): moves it, and says to what; snapPin false keeps it off the
//     nearest road, for a spot that was saved
export function useChainUpPin(map, callout, feature) {
  const { setAlertContext } = useContext(AlertContext);
  const [ pin, setPin ] = useState(() => getPin(feature));
  if (pin.feature !== feature) { setPin(getPin(feature)); }
  const lookup = useRef(0); // ignore results from an earlier pin position

  const boundaries = useSelector(selectAllServiceAreaBoundaries);
  const boundariesRef = useRef();
  boundariesRef.current = boundaries;

  const update = (change) => setPin((prev) => ({ ...prev, ...change(prev) }));

  // outside all areas it keeps the last one
  const getPlace = (at, prev) => ({ at, areaId: areaAt(boundariesRef.current, g2ll(at))?.id ?? prev.areaId });

  // the areas can load after the pin was placed
  useEffect(() => update((prev) => prev.at && getPlace(prev.at, prev)), [boundaries]);

  // snap pin to nearest road, then load landmarks around it
  const locate = async (coords, snapPin = true) => {
    const creating = !feature.get('raw');
    const current = ++lookup.current;
    update(() => ({ nearby: {}, road: undefined, route: null, pending: new Set(['road']) }));

    let found;
    try {
      found = await getDRA(coords, null, map);
    } catch {
      if (current !== lookup.current) { return; }
      update((prev) => ({ ...getPlace(coords, prev), road: null, pending: new Set() }));
      placeCallout(map, callout, coords); // follows the pin where it was left
      setAlertContext({ message: 'The road could not be checked. Try again.' });
      return;
    }
    if (current !== lookup.current) { return; }

    const { properties, closest } = found;
    if (snapPin && closest) { coords = ll2g(closest.geometry.coordinates); }
    feature.getGeometry().setCoordinates(coords);
    placeCallout(map, callout, coords);

    const lnglat = g2ll(coords);
    const roadName = getRoadName(properties);
    const road = { name: transform_road_abbreviations(roadName), aliases: getRoadNames(properties) };
    update((prev) => ({
      ...getPlace(coords, prev),
      road: properties ? { name: road.name, alias: getAliases(road)[0] } : null,
      pending: new Set(creating ? ['route'] : []),
    }));

    // route comes from geometry on the backend, same lookup as create
    if (creating) {
      void getChainUpRoute(lnglat)
        .catch(() => null) // 400: nothing nearby
        .then((route) => {
          if (current !== lookup.current) { return; }
          update((prev) => ({ route, pending: without(prev.pending, 'route') }));
        });
    }
    if (!properties) { return; }

    // a source that fails is among the answers; some roads have no name
    void getNearby('set start', { ...properties, name: roadName || '', coords: lnglat }, (action) => {
      if (current !== lookup.current) { return; }
      if (action.type === 'add to pending') {
        update((prev) => ({ pending: new Set(prev.pending).add(action.value) }));
      } else if (action.type === 'add candidates') {
        update((prev) => ({
          nearby: { ...prev.nearby, [action.source]: action.value },
          pending: without(prev.pending, action.source),
        }));
      }
    });
  };

  const moveTo = (coords, snap, snapPin) => {
    update(() => ({ snap }));
    void locate(coords, snapPin);
  };

  useEffect(() => {
    if (!feature || !callout) { return; }

    feature.set('canDrag', true);
    feature.dragEnd = (coords) => moveTo(coords, 'Manually specified');
    void locate(feature.getGeometry().getCoordinates(), !feature.get('raw')); // edit keeps the saved spot

    return () => {
      lookup.current++; // drop lookups still in flight
      callout.setPosition(undefined);
      feature.set('canDrag', false);
      delete feature.dragEnd;
    };
  }, [feature, callout]);

  return {
    ...pin,
    isPending: pin.pending.size > 0,
    candidates: Object.values(pin.nearby).flat()
      .filter((c) => !c.isError)
      .sort((a, b) => a.distance - b.distance),
    moveTo,
  };
}

// The panel to create or edit a chain-up.
// Props:
//   feature: its pin on the map; without raw data it is a new one
//   pin: from useChainUpPin
//   serviceAreas
//   onClose: called with the saved chain-up, or null when cancelled
//   onChanged: called when someone else has changed or deleted it. Gives feature its latest data,
//     and returns that, or null when it is gone and the panel goes with it
export default function EditChainUp({ feature, pin, serviceAreas, onClose, onChanged }) {
  const { setAlertContext } = useContext(AlertContext);
  const chainup = feature.get('raw');
  const creating = !chainup;
  const originalCoords = useRef(feature.getGeometry().getCoordinates());
  const panelRef = useRef();

  const [ name, setName ] = useState(chainup?.name || '');
  const [ description, setDescription ] = useState(chainup?.description || '');
  const [ direction, setDirection ] = useState(DIRECTION_ITEMS.find((d) => d.value === chainup?.direction) || DIRECTION_ITEMS[0]);
  const [ saving, setSaving ] = useState(false);
  const [ submitted, setSubmitted ] = useState(false); // show errors after first save attempt

  // service area follows the pin; district is its parent
  const { areaId, snap, route, isPending } = pin;
  const area = serviceAreas.find((sa) => sa.id === areaId);
  const district = useSelector((state) => area && selectDistrictById(state, area.parent));

  const snapItems = pin.candidates
    .filter((c) => SNAP_SOURCES.has(c.source))
    .map((c) => ({ name: c.phrase, candidate: c }));

  const cancel = () => {
    feature.getGeometry().setCoordinates(originalCoords.current);
    onClose(null);
  };

  const errors = {};
  if (!name.trim()) { errors.name = 'Name is required'; }
  if (!description.trim()) { errors.description = 'Detailed location is required'; }
  if (creating && !route) { errors.location = 'Current location is not a valid Ministry road for chain-ups'; }
  const shown = submitted ? errors : {};

  // the right-click menu that opened it is gone, so Tab goes on from here
  useEffect(() => { panelRef.current.focus({ preventScroll: true }); }, []);

  const save = () => {
    setSubmitted(true);
    if (Object.keys(errors).length) {
      // the button is always in view, but the first error may not be
      requestAnimationFrame(() => {
        panelRef.current?.querySelector('[data-invalid]')?.scrollIntoView({ block: 'center' });
      });
      return;
    }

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
      onClose(saved);
    }).catch(async (err) => {
      if (!creating && err instanceof NotFoundError) {
        showLatest(await onChanged());
      } else {
        setAlertContext({ message: err.message || `Could not ${creating ? 'create' : 'update'} chain-up` });
      }
      setSaving(false);
    });
  };

  // What someone else saved meanwhile, except where it was changed here too
  const showLatest = (latest) => {
    if (!latest) { return; }

    if (name === chainup.name) { setName(latest.name); }
    if (description === chainup.description) { setDescription(latest.description); }
    if (direction.value === chainup.direction) {
      setDirection(DIRECTION_ITEMS.find((d) => d.value === latest.direction) || DIRECTION_ITEMS[0]);
    }

    const coords = feature.getGeometry().getCoordinates();
    const latestCoords = ll2g(latest.primary_point.coordinates);
    const isPinMoved = coords.some((c, i) => c !== originalCoords.current[i]);
    const isLatestMoved = latestCoords.some((c, i) => c !== originalCoords.current[i]);
    originalCoords.current = latestCoords;
    if (isLatestMoved && !isPinMoved) {
      // Here already, as a road lookup that fails leaves the pin where it is
      feature.getGeometry().setCoordinates(latestCoords);
      pin.moveTo(latestCoords, 'Current location', false);
    }
  };

  const footer = (
    <>
      <Button icon={faCircleCheck} bold disabled={saving || isPending} onClick={save}>
        {creating ? 'Create' : 'Update'}
      </Button>

      <Button variant='tertiary' icon={faXmark} bold disabled={saving} onClick={cancel}>
        Cancel
      </Button>
    </>
  );

  return (
    <PanelShell
      ref={panelRef}
      tabIndex={-1}
      title={`${creating ? 'Create' : 'Edit'} chain-up`}
      footer={footer}>

      <FormCard title='Details' heading='h3'>
        <div className='details'>
          <div className='field'>
            <span className='label'>District</span>
            <p>{areaLabel(district)}</p>
          </div>
          <div className='field'>
            <span className='label'>Service Area</span>
            <p>{areaLabel(area)}</p>
          </div>
          { !creating &&
            <div className='field'>
              <span className='label'>Active chain-up</span>
              <p>No</p>
            </div>
          }
        </div>

        <div className='field'>
          <span className='label'>Direction</span>
          <RIDEDropdown aria-label='Direction' scrollToMenu items={DIRECTION_ITEMS} handler={setDirection} value={direction} />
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
      </FormCard>

      <FormCard title='Location' heading='h3'>
        <div className='field'>
          <span className='label'>Snap to</span>
          { isPending
            ? <div className='loading-select'>{snap}<Spinner size='sm' label='' /></div>
            : <RIDEDropdown
                aria-label='Snap to'
                scrollToMenu
                items={snapItems}
                // without the distance
                handler={({ name, candidate }) => pin.moveTo(ll2g(candidate.coords), name.replace(/^(At |.+? of )/, ''))}
                value={snap}
                error={shown.location} />
          }
        </div>
      </FormCard>
    </PanelShell>
  );
}
