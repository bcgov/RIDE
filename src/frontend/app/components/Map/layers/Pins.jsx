import { useContext, useEffect, useRef, useState } from 'react';
import { useSelector } from 'react-redux';

import { faCircleMinus, faCirclePlus, faTrashCan } from '@fortawesome/pro-regular-svg-icons';

import { Point, LineString } from 'ol/geom';
import { linear } from 'ol/easing';
import * as ol from 'ol';
import GeoJSON from 'ol/format/GeoJSON';
import VectorLayer from 'ol/layer/Vector';
import VectorSource from 'ol/source/Vector';

import { AlertContext, AuthContext, MapContext } from '../../../contexts';
import { API_HOST } from '../../../env';
import { getRoute, getRouteWithoutClosures, getRouteWithoutClosuresOrFSRs } from '../../../shared';
import { get, repeatsRoad } from '../../../shared/helpers';
import { getNearby } from '../../../events/forms/Location/helpers';
import {
  Drag, g2ll, getDRA, getMotion, getRoadName, getRoadNames, getSnapped, ll2g, selectFeature,
} from '../helpers';
import { PinFeature } from '../feature';
import { transform_road_abbreviations } from "../../shared/helper";
import ContextMenu from '../../../events/ContextMenu';

globalThis.ol = ol;

function layerStyle(feature) {
  if (!feature.get('visible')) { return null; }
  if (feature.get('selected')) { return feature.active; }
  if (feature.get('isPreview')) { return feature.preview; }
  return feature.get('hovered') ? feature.hover : feature.normal;
}


// Drops the answers of a lookup still under way, which would otherwise change
// whatever event is open by the time they arrive
function stopLookup(point) {
  if (point) { point.lookup = null; }
}

// A dispatch for the answers about the landmarks near a pin. They go to the side of the
// event the pin is on by then, as an end pin becomes the start when that one is removed.
// Once the pin is moved or gone they are dropped
export function getLandmarkDispatch(point, dispatch) {
  const { lookup } = point;
  return (action) => {
    if (point.lookup === lookup) { dispatch({ ...action, subkey: point.action.split(' ')[1] }); }
  };
}

// Takes the pins and the route between them off the map
function removePins(map) {
  stopLookup(map.start);
  stopLookup(map.end);
  map.pins.getSource().removeFeature(map.start);
  map.pins.getSource().removeFeature(map.end);
  map.pins.getSource().remove('start nearby intersections');
  map.pins.getSource().remove('end nearby intersections');
  map.route.getGeometry().setCoordinates([]);
  map.start = map.end = null;
}

export function clearPins(map) {
  removePins(map);
  selectFeature(map, null);
}


const layer = new VectorLayer({
  classname: 'pins',
  visible: true,
  source: new VectorSource({ format: new GeoJSON() }),
  style: layerStyle,
});

layer.listenForClicks = true;
layer.listenForContext = true;
layer.listenForHover = true;
layer.canDragFeatures = true;
layer.setZIndex(1000);
layer.getSource().remove = (name) => {
  layer.getSource().forEachFeature((feature) => {
    if (feature.get('name') === name) {
      layer.getSource().removeFeature(feature);
    }
  });
}


function transform_prop_value(value) {
  // Transform all strings
  if (typeof value === 'string') {
    return transform_road_abbreviations(value);
  }

  // Transform strings in array
  if (Array.isArray(value)) {
    return value.map((item) => (
      typeof item === 'string' ? transform_road_abbreviations(item) : item
    ));
  }

  // Do nothing for other types
  return value;
}


// The provincial road service often takes over ten seconds
const LOOKUP_TIMEOUT = 45 * 1000;

function withTimeout(promise) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('Road lookup timed out')), LOOKUP_TIMEOUT);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}


/* The location of a pin once its road is known: the pending location with the
 * road's properties, its display name and aliases, and road abbreviations
 * expanded.  `properties` is empty when no road was found.
 */
export function pinLocation(location, properties, timezone) {
  // Prioritize Highway name with number
  const name = transform_road_abbreviations(getRoadName(properties)) || 'error';

  const aliases = [...new Set(getRoadNames(properties))].filter((alias) => !repeatsRoad(alias, name));

  const resolved = {
    ... location,
    ... properties,
    ... timezone,
    name,
    alias: aliases[0],
    aliases,
    pending: false,
    nearbyPending: true
  };

  // apply road abbreviation expansions
  return Object.fromEntries(
    Object.entries(resolved).map(([key, val]) => [key, transform_prop_value(val)])
  );
}


/* Handler for any event that triggers updating the point and related info
  * (such as dragging the pin to a new location):
  *   1. reset the form data for the point
  *   2. get the DRA info and update the form data
  *   3. move the pin to the closest geometric feature
  *   4. get the nearby references and add them to the form data
  *
  * If a lookup fails, the point gets the name 'error', so the event can't be
  * published, and `lookupFailed`, so the form offers to try again. That uses
  * `lookupZoom`, as the zoom decides which roads count: pass it as `e.zoom`.
  *
  * `snapped` optional: pass when caller already computed it (e.g. guarded drag).
  */
export async function applyPinLocationUpdate(e, point, dispatch, snapped, search) {
  point.set('dra', null);
  const snappedCoord = snapped ?? getSnapped(e.coordinate, e.pixel, e.map);
  const coords = g2ll(snappedCoord);
  const [ lng, lat ] = coords;
  const zoom = e.zoom ?? e.map.getView().getZoom();

  // Answers for an earlier position of the pin are ignored
  const lookup = {};
  point.lookup = lookup;

  let location = {
    name: 'pending',
    pending: true,
    lookupFailed: undefined,
    nearbyPending: false,
    nearbyError: '',
    coords,
    candidates: [],
  };

  // Holds publishing from the moment the pin moves
  dispatch({ type: point.action, value: { ...location } });

  let properties, closest;
  try {
    const timezone = await withTimeout(get(`${API_HOST}/api/timezone`, { lat, lng }));
    if (point.lookup !== lookup) { return; }
    Object.assign(location, timezone);

    dispatch({ type: point.action, value: { ...location } });

    point.getGeometry().setCoordinates(snappedCoord);
    ({ properties, closest } = await withTimeout(getDRA(snappedCoord, point, e.map, zoom)));
    if (point.lookup !== lookup) { return; }
  } catch (error) {
    console.error(error);
    if (point.lookup === lookup) {
      dispatch({
        type: point.action,
        value: { ...location, name: 'error', pending: false, lookupFailed: true, lookupZoom: zoom },
      });
    }
    return;
  }

  point.set('dra', properties);

  updateRoute(e.map);

  location = pinLocation(location, properties);

  dispatch({ type: point.action, value: location, });

  if (closest) {
    const coords = ll2g(closest.geometry.coordinates);
    point.getGeometry().setCoordinates(coords);
  }

  if (properties) {
    const landmarkDispatch = getLandmarkDispatch(point, dispatch);
    // A source that fails is among its answers
    void getNearby(point.action, location, landmarkDispatch);
    if (search) {
      void getNearby(point.action, location, landmarkDispatch, search);
    }
  }
}

function canSetStartAtCoordinate(map, coordinate, authContext) {
  if (authContext?.is_approver) { return true; }

  const areaIds = new Set((authContext?.service_areas || []).map((id) => String(id)));
  if (!areaIds.size) { return false; }

  const boundaryLayer = map?.get('boundaries');
  if (!boundaryLayer) { return false; }

  const features = boundaryLayer.getSource().getFeatures();
  return features.some((feature) => (
    feature.get('type') === 'serviceAreas' &&
    areaIds.has(String(feature.get('id'))) &&
    feature.getGeometry()?.intersectsCoordinate(coordinate)
  ));
}


export const guardedEndHandler = async (e, point, dispatch, authContext, setAlertContext, event) => {
  const snapped = getSnapped(e.coordinate, e.pixel, e.map);
  const dragStartCoordinate = point.get('dragStartCoordinate');

  if (point.action === 'set start' &&
      dragStartCoordinate &&
      !canSetStartAtCoordinate(e.map, snapped, authContext)) {

    point.getGeometry().setCoordinates(dragStartCoordinate);
    point.unset('dragStartCoordinate', true);
    updateRoute(e.map);
    setAlertContext?.({ message: 'You do not have write access to this area.' });
    return;
  }

  const search = event.location[point.get('style')].search;
  point.unset('dragStartCoordinate', true);
  applyPinLocationUpdate(e, point, dispatch, snapped, search);
};


const getPinPositions = (map) => (
  [map.start, map.end].map((pin) => String(pin?.getGeometry().getCoordinates())).join(' ')
);

/* Given an always present (possibly empty) route feature on the map: if
 * there's a start and end point, ask for a route, and if a route is received,
 * update the feature's geometry.  Otherwise, blank the geometry to hide the
 * route
 */
export const updateRoute = async (map) => {
  let route = [], tlids = [], route2 = [], route3 = [];
  const positions = getPinPositions(map);

  if (map.start && map.end && map.start.get('dra') && map.end.get('dra')) {
    const startCoordinates = g2ll(map.start.getGeometry().getCoordinates());
    const endCoordinates = g2ll(map.end.getGeometry().getCoordinates());
    const results = await getRoute(startCoordinates, endCoordinates);
    const results2 = await getRouteWithoutClosures(startCoordinates, endCoordinates);
    const results3 = await getRouteWithoutClosuresOrFSRs(startCoordinates, endCoordinates);

    if (results.route) {
      route = results.route.map((pair) => ll2g(pair));
      tlids = results.tlids;
    }

    if (results2.route) {
      route2 = results2.route.map((pair) => ll2g(pair));
    }

    if (results3.route) {
      route3 = results3.route.map((pair) => ll2g(pair));
    }

    // The pins were moved or removed in the meantime
    if (getPinPositions(map) !== positions) { return; }
  }

  map.route.set('tlids', tlids);
  map.route.getGeometry().setCoordinates(route);
  map.route2.getGeometry().setCoordinates(route2);
  map.route3.getGeometry().setCoordinates(route3);
}


export default function PinsLayer({ event, dispatch }) {
  const { authContext } = useContext(AuthContext);
  const { setAlertContext } = useContext(AlertContext);
  const { map } = useContext(MapContext);
  const [ contextMenu, setContextMenu ] = useState([]);
  const menuRef = useRef();
  const eventRef = useRef();
  const authContextRef = useRef(authContext);
  const debugOptions = useSelector(state => state.debugging);

  eventRef.current = event;
  authContextRef.current = authContext;

  useEffect(() => {
    if (!map) { return; }

    if (!map.get('pins')) {
      // clear pins from previous map
      layer.getSource().clear();

      map.addLayer(layer);
      map.pins = layer;
      map.set('pins', layer);
      map.on('contextmenu', contextHandler);
      map.getInteractions().extend([
        new Drag({
          endHandler: (e, point, dispatch) => guardedEndHandler(
            e,
            point,
            dispatch,
            authContextRef.current,
            setAlertContext,
            eventRef.current,
          ),
          menuRef,
          resetContextMenu: () => setContextMenu([]),
          dispatch
        })
      ]);

      map.route = new PinFeature({
        style: 'route',
        geometry: new LineString([]),
        isVisible: true,
        noSelect: true
      });
      layer.getSource().addFeature(map.route);
      map.route2 = new PinFeature({
        style: 'route2',
        geometry: new LineString([]),
        isVisible: debugOptions.alternateRoutes,
        noSelect: true
      });
      map.get('debug').getSource().addFeature(map.route2);

      map.route3 = new PinFeature({
        style: 'route3',
        geometry: new LineString([]),
        isVisible: debugOptions.alternateRoutes,
        noSelect: true
      });
      map.get('debug').getSource().addFeature(map.route3);

      // pin for search result
      map.location = new PinFeature({
        style: 'location',
        geometry: new Point([]),
        isVisible: true
      });
      map.location.noHover = true;
      map.location.noSelect = true;
      layer.getSource().addFeature(map.location);
    }
  });

  useEffect(() => {
    map?.route2.set('visible', debugOptions.alternateRoutes);
    map?.route3.set('visible', debugOptions.alternateRoutes);
  }, [debugOptions])

  // co-ordinate visible pins with current event
  useEffect(() => {
    if (!map || event?.from_bulk) { return; }

    const evt = event.preview || event;

    // The points of an avalanche area can't be dragged, so they have no pins
    if (evt.location.avalanche) {
      removePins(map);
      void updateRoute(map); // without pins it only clears the route
      return;
    }

    if (evt.location.start?.name && (event.showForm || event.showHistory)) { // start location but no pin
      const coords = ll2g(evt.location.start.coords);
      if (map.start) {
        map.start.getGeometry().setCoordinates(coords);
      } else {
        map.start = new PinFeature({
          style: 'start',
          geometry: new Point(coords),
          action: 'set start',
          isVisible: true,
          canDrag: true,
        });
        map.start.set('dra', evt.location.start)
        map.pins.getSource().addFeature(map.start);
      }
    } else if (map.start) { // no start location but start pin exists
      // map.pins.getSource().removeFeature(map.start);
      // console.log('removing');
      // map.start = null;
    }

    if (evt.location.end?.name && (event.showForm || event.showHistory)) { // end location but no pin
      const coords = ll2g(evt.location.end.coords);
      if (map.end) {
        map.end.getGeometry().setCoordinates(coords);
      } else {
        map.end = new PinFeature({
          style: 'end',
          geometry: new Point(coords),
          action: 'set end',
          isVisible: true,
          canDrag: true,
        });
        map.end.set('dra', evt.location.end);
        map.pins.getSource().addFeature(map.end);
      }

      const route = evt.geometry?.geometries[2]?.coordinates;
      if (route && route.length > 0) {
        map.route.getGeometry().setCoordinates(route.map(cc => ll2g(cc)))
      }

    } else if (map.end) { // no end location but end pin exists
      map.pins.getSource().removeFeature(map.end);
      map.end = null;
    }

    // The history view shows the pins too, but only the form changes the event
    [map.start, map.end].forEach((pin) => {
      pin?.set('canDrag', event.showForm);
      pin?.set('isPreview', !!event.preview);
    });

    if (!event.showForm) {
        map.route.getGeometry().setCoordinates([]);
    }

    updateRoute(map);
  }, [event]);

  /* Remove a pin from the map and update the event.  If the pin removed is the
   * start pin and there's an end pin, make the end pin the new start pin.
   * Without another pin the event is nowhere, so its form closes, as with Cancel.
   */
  const removePin = (feature, map) => {
    if (feature === map.start && !map.end) {
      clearPins(map);
      dispatch({ type: 'reset form', cancel: true });
      return;
    }

    const source = map.pins.getSource();
    stopLookup(feature);
    if (feature === map.start) {
      source.removeFeature(map.start);
      source.remove('start nearby intersections')

      map.end.changeStyle('start');
      map.end.action = 'set start';
      map.start = map.end;
      map.end = null;
      source.forEachFeature((feature) => {
        if (feature.get('name') === 'end nearby intersections') {
          feature.set('name', 'start nearby intersections');
        }
      });
      dispatch({
        type: 'swap location',
        source: 'end',
        value: eventRef.current.location.end,
        target: 'start'
      });
    } else if (feature === map.end) {
      source.removeFeature(map.end);
      source.remove('end nearby intersections')
      map.end = null;
      dispatch({ type: 'remove location', key: 'end' });
    }
    updateRoute(map);
  }


  const contextHandler = (e) => {
    e.preventDefault();
    const feature = e.map.getFeaturesAtPixel(e.pixel, {
      layerFilter: (layer) => layer.listenForClicks,
    })[0];

    menuRef.current.style.left = (e.pixel[0] + 4) + 'px';
    menuRef.current.style.top = (e.pixel[1] + 4) + 'px';
    menuRef.current.style.visibility = undefined;

    if (feature) {
      const map = e.map; // necessary to bind map for callback below

      const coordinate = e.coordinate;
      const pixel = e.pixel;

      if (feature === e.map.route) { return; }
      if (feature === e.map.start || feature === e.map.end) {
        e.stopPropagation();
        setContextMenu([
          // Not in the history view: without a start point there is nothing left to show
          ...(eventRef.current.showForm ? [{
            label: 'Remove pin',
            icon: faTrashCan,
            action: (e) => {
              e.stopPropagation();
              removePin(feature, map);
              setContextMenu([]);
            }
          }] : []),
          {
            label: 'Dump pin to console',
            action: (e) => {
              e.stopPropagation();
              console.log(feature.getProperties());
              setContextMenu([]);
            },
            debugging: true,
          },
          {
            label: 'Dump point to console',
            action: (e) => {
              e.stopPropagation();
              console.log(eventRef.current?.location[feature.get('style')]);
              setContextMenu([]);
            },
            debugging: true,
          },
        ]);
      } else if (feature.get('type') === 'reference location') {
        e.stopPropagation();
        const items = [];
        const point = eventRef.current?.location[feature.get('subkey')];
        const id = feature.get('raw').id;

        if (!eventRef.current.location.end?.name && eventRef.current.showForm) {
          items.push({
            label: 'Add end point',
            icon: faCirclePlus,
            action: () => {
              setContextMenu([]);
              map.end = new PinFeature({
                style: 'end',
                geometry: new Point(coordinate),
                action: 'set end',
                isVisible: true,
                canDrag: true,
              });
              map.pins.getSource().addFeature(map.end);
              map.getView().animate({ center: coordinate, duration: getMotion(250), easing: linear });
              applyPinLocationUpdate({ coordinate, pixel, map, }, map.end, dispatch);
            }
          });
      }

      if (point) {
          if (point.nearby.filter((nearby) => nearby.id === id).length === 0) {
            items.push({
              label: 'Add nearby landmark',
              icon: faCirclePlus,
              action: (e) => {
                e.stopPropagation();
                dispatch({ type: 'add nearby', key: feature.get('subkey'), candidate: feature.get('raw')});
                setContextMenu([]);
              },
            });
          } else {
            items.push({
              label: 'Remove nearby landmark',
              icon: faCircleMinus,
              action: (e) => {
                e.stopPropagation();
                dispatch({ type: 'remove nearby', key: feature.get('subkey'), id});
                setContextMenu([]);
              },
            });
          }
        }

        items.push({
            label: 'Dump feature to console',
            action: (e) => {
              e.stopPropagation();
              console.log(feature);
              setContextMenu([]);
            },
            debugging: true,
          },
          {
            label: 'Dump point to console',
            action: (e) => {
              e.stopPropagation();
              console.log(feature.getProperties());
              setContextMenu([]);
            },
            debugging: true,
          },
        );
        setContextMenu(items);
      }
    }
  };

  return (
    <ContextMenu ref={menuRef} options={contextMenu} setContextMenu={setContextMenu} narrow />
  );
}
