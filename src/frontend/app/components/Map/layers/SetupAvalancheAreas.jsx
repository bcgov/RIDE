// React
import { use, useEffect, useRef, useState } from 'react';
import { useDispatch, useSelector } from 'react-redux';

// External imports
import { faLocationDot, faPencil, faPlus, faTrashCan, faXmark } from '@fortawesome/pro-regular-svg-icons';
import { faCircleDot } from '@fortawesome/pro-solid-svg-icons';
import * as turf from '@turf/turf';

// OpenLayers
import { Feature } from 'ol';
import { containsExtent } from 'ol/extent';
import { LineString, Point } from 'ol/geom';
import GeoJSON from 'ol/format/GeoJSON';
import Overlay from 'ol/Overlay';
import VectorLayer from 'ol/layer/Vector';
import { getPointResolution } from 'ol/proj';
import Cluster from 'ol/source/Cluster';
import VectorSource from 'ol/source/Vector';

// Internal imports
import { AlertContext, MapContext } from '../../../contexts';
import { API_HOST } from '../../../env';
import { getNearby } from '../../../events/forms/Location/helpers';
import { getRoute } from '../../../shared';
import { NetworkError, get } from '../../../shared/helpers';
import ConfirmDialog from '../../shared/ConfirmDialog';
import { ROAD_ABBREVIATIONS } from '../../shared/helper';
import {
  DELETED_MESSAGE, HIDDEN_AREA_MESSAGE, LOCKED_MESSAGE, LOOKUP_FAILED_MESSAGE, MIDPOINT_TOLERANCE_METRES, MIN_LENGTH_METRES,
  NOT_MINISTRY_MESSAGE, NO_ROAD_MESSAGE, NO_SERVICE_AREA_MESSAGE, SAME_ROAD_MESSAGE, distanceFromRoute,
  getReferences, getRoadName, isMidpoint, midpointMessage, orderPoints, pointKey, pointTitle, positionOnRoute,
  routeProblem, shorterRoute, withoutToast,
} from '../../../mapsetup/helpers';
import { areaAt } from '../../../mapsetup/EditChainUp';
import MapCallout, { PointMarker, placeCallout } from '../../../mapsetup/MapCallout';
import { deleteAvalancheArea, fetchAvalancheArea } from '../../../slices/avalancheAreas';
import { selectAllServiceAreaBoundaries } from '../../../slices/serviceAreaBoundaries';
import RideFeature from '../feature';
import {
  coordsMatch, featuresAtPixel, g2ll, getDRA, getDRASegments, ll2g, selectFeature, snapToRoad,
} from '../helpers';
import {
  avalancheAreaStyles, avalancheCountStyle, avalancheMarkerStyles, avalanchePinStyle, avalancheRouteStyles,
} from '../styles';
import { pinLocation } from './Pins';

/* DBC22-7831: avalanche areas on the Map settings page, and, for superusers, the
 * pins and route for creating or editing one.
 *
 * Pins and the route have their own layers.  The editor holds each point's
 * accepted location and the accepted route; a pin's new spot is looked up,
 * checked, and only then written to the editor.  Each lookup has a token, so
 * results for an earlier spot, or from before the editor closed, are dropped.
 */

// while dragged, a pin stops this far short of its neighbours
const DRAG_GAP_PIXELS = 20;
// and start and end stop this much further apart than the minimum, so the
// route found on the drop still passes
const DRAG_MARGIN_METRES = 10;

// areas, the route and pins are found this many pixels away, for hover,
// click and right-click alike
const HIT_TOLERANCE = 6;

// zoomed out past this, in map units per pixel, each area is one marker
const MARKER_RESOLUTION = 156543.03392804097 / 2 ** 10;

// markers this many pixels apart or closer show as one, with their count
const MARKER_DISTANCE = 30;

// a right-click this many pixels from a road or the route is on it
const ROAD_TOLERANCE = 12;
// and from its middle, with half the width it is drawn at
const ROAD_REACH = ROAD_TOLERANCE + 6;

// start or end dragged past the route snaps to its road this many pixels away
const SNAP_TOLERANCE = 50;

// a reference lookup still running after this long counts as done, with
// nothing found, so a slow one doesn't hold the save
const NEARBY_TIMEOUT_MS = 10000;

const END_HINT = 'Right click again to add an avalanche area end point';
const MIDPOINT_HINT = 'Right click again between start and end to set midpoints';

const hasRoad = (location) => !!location?.name && location.name !== 'error';

/* The ids of the Ministry routes near a lng/lat point, nearest first; more
 * than one where highways share the road.  The lookup refuses a point near
 * none with a 400, which gives none here; any other failure is thrown.
 */
async function ministryRoutes([ lng, lat ]) {
  try {
    const routes = await get(`${API_HOST}/api/avalanche-areas/routes`, { lat, lng });
    return routes.map((route) => route.id);
  } catch (error) {
    if (error instanceof NetworkError && error.message.includes('not a valid Ministry road')) { return []; }
    throw error;
  }
}

// road names as saved may use either form
const sameRoadName = (a, b) => a?.replaceAll('Hwy ', 'Highway ') === b?.replaceAll('Hwy ', 'Highway ');

// words a road name may have spelled out where the road atlas abbreviates them
const EXPANDED_WORDS = new Set(Object.values(ROAD_ABBREVIATIONS).flatMap((words) => words.split(/\s+/)));

/* A CQL filter for the DRA segments that could be on the named road: a
 * highway by its route number, and any other road by the words of its name
 * that are never abbreviated
 */
function roadFilter(name) {
  const quoted = (value) => `'${value.replaceAll("'", "''")}'`;
  const highway = /^(?:Hwy|Highway) (\d\S*)$/.exec(name);
  if (highway) {
    const number = highway[1];
    const prefix = `${number}+%`;
    return `(HIGHWAY_ROUTE_NUMBER = ${quoted(number)} OR HIGHWAY_ROUTE_NUMBER LIKE ${quoted(prefix)})`;
  }
  const words = name.split(/\s+/).filter((word) => word && !EXPANDED_WORDS.has(word));
  const pattern = `%${words.join('%')}%`;
  return `ROAD_NAME_FULL LIKE ${quoted(pattern)}`;
}

/* Midpoints are checked against the route, so not while it may change, and
 * one new midpoint at a time: one still being placed has no spot to order by
 */
function canAddMidpoint(editor) {
  return !editor.lookups.start && !editor.lookups.end && !editor.lookups.route &&
    !editor.order.some((key) => isMidpoint(key) && !editor.points[key]?.location?.coords);
}

function isOnRoad(map, pixel) {
  return map.getFeaturesAtPixel(pixel, { hitTolerance: ROAD_TOLERANCE })
    .some((feature) => feature.get('mvt:layer')?.startsWith('DRA Roads'));
}

function unhoverPin(map) {
  const pin = map.hoveredFeature;
  if (pin?.get('type') !== 'avalanche pin') { return; }

  pin.set('hovered', false);
  map.hoveredFeature = null;
}

// a pin is also drawn hovered while it is linked to its side panel card
function layerStyle(feature) {
  if (!feature.get('visible')) { return null; }
  if (feature.get('selected')) { return feature.active; }
  return feature.get('hovered') || feature.get('linked') ? feature.hover : feature.normal;
}

function addAvalancheAreasLayer(map) {
  if (!map.get('avalancheAreas')) {
    const layer = new VectorLayer({
      classname: 'avalanche-areas',
      visible: true,
      source: new VectorSource({ format: new GeoJSON() }),
      style: layerStyle,
      renderBuffer: 30,
      maxResolution: MARKER_RESOLUTION,
    });
    layer.listenForHover = true;
    layer.listenForClicks = true;
    layer.hitTolerance = HIT_TOLERANCE;
    layer.setZIndex(250);  // above the highway symbols
    map.addLayer(layer);
    map.set('avalancheAreas', layer);
  }
  return map.get('avalancheAreas');
}

// a marker darkens with its area, and a count shows how many areas it stands for
function markerStyle(feature) {
  const members = feature.get('features');
  if (members) { return avalancheCountStyle(members.length); }
  return feature.get('hovered') || feature.get('line').get('selected') ? feature.hover : feature.normal;
}

// one area's own marker, or a new one for several
function createCluster(point, features) {
  if (features.length > 1) { return new RideFeature({ geometry: point, features, isVisible: true }); }

  const marker = features[0].get('marker');
  marker.setGeometry(point);
  return marker;
}

// the areas shown, each as a marker at the middle of its line, while zoomed out
function addMarkersLayer(map) {
  if (!map.get('avalancheMarkers')) {
    const layer = new VectorLayer({
      classname: 'avalanche-markers',
      visible: true,
      source: new Cluster({ distance: MARKER_DISTANCE, source: new VectorSource(), createCluster }),
      style: markerStyle,
      minResolution: MARKER_RESOLUTION,
    });
    layer.listenForHover = true;
    layer.listenForClicks = true;
    layer.hitTolerance = HIT_TOLERANCE;
    layer.setZIndex(251);  // above the areas
    // for an area selected or not
    addAvalancheAreasLayer(map).getSource().on('change', () => layer.changed());
    map.addLayer(layer);
    map.set('avalancheMarkers', layer);
  }
  return map.get('avalancheMarkers');
}

// the route between start and end, while creating or editing an area
function addRouteLayer(map) {
  if (!map.get('avalancheRoute')) {
    const layer = new VectorLayer({
      classname: 'avalanche-route',
      visible: true,
      source: new VectorSource({ format: new GeoJSON() }),
      style: layerStyle,
    });
    layer.listenForHover = true;
    layer.listenForClicks = true;
    layer.hitTolerance = HIT_TOLERANCE;
    layer.setZIndex(1000);
    layer.getSource().addFeature(new RideFeature({
      styles: avalancheRouteStyles,
      geometry: new LineString([]),
      isVisible: true,
      noSelect: true,
      cursor: 'default',
    }));
    map.addLayer(layer);
    map.set('avalancheRoute', layer);
  }
  return map.get('avalancheRoute');
}

const routeFeature = (map) => addRouteLayer(map).getSource().getFeatures()[0];

function addPinsLayer(map) {
  if (!map.get('avalanchePins')) {
    const layer = new VectorLayer({
      classname: 'avalanche-pins',
      visible: true,
      source: new VectorSource({ format: new GeoJSON() }),
      style: layerStyle,
    });
    layer.listenForHover = true;
    layer.listenForClicks = true;
    layer.canDragFeatures = true;
    layer.hitTolerance = HIT_TOLERANCE;
    layer.setZIndex(1001);  // above the route
    map.addLayer(layer);
    map.set('avalanchePins', layer);
  }
  return map.get('avalanchePins');
}

// a pin's styles; midpoints show their number along the route
function pinStyles(key, number) {
  const kind = isMidpoint(key) ? 'mid' : key;
  const label = number ? String(number) : '';
  const normal = avalanchePinStyle(kind, 1, label);
  return { static: normal, hover: avalanchePinStyle(kind, 1.2, label), active: normal };
}

/* The stretch of the route a dragged pin may take, in metres along it, from
 * its positions as measured for the drag and the gap kept from its neighbours
 */
function dragRange(key, drag, gap) {
  // no gap where it would leave a midpoint no room, and start and end get
  // no closer than they began; one metre keeps the order
  let spacing;
  if (isMidpoint(key)) {
    spacing = drag.next - drag.previous >= 2 * gap ? gap : 1;
  } else {
    const neighbour = key === 'start' ? drag.next : drag.previous;
    spacing = Math.max(1, Math.min(gap, Math.abs(neighbour - drag.own)));
  }

  let low = drag.previous === undefined ? 0 : drag.previous + spacing;
  let high = drag.next === undefined ? drag.length : drag.next - spacing;
  if (key === 'start') { high = Math.min(high, drag.end - MIN_LENGTH_METRES - DRAG_MARGIN_METRES); }
  if (key === 'end') { low = Math.max(low, drag.start + MIN_LENGTH_METRES + DRAG_MARGIN_METRES); }
  high = Math.max(0, Math.min(high, drag.length));
  low = Math.min(Math.max(low, 0), high);
  return [ low, high ];
}

// how far each kind of pin is drawn around its spot, hovered, as [x, y, radius]
// in pixels; the end pin stands above its tip
const PIN_EXTENTS = { start: [0, 0, 17], end: [0, -15, 16], mid: [0, 0, 13] };

const pinRank = (pin) => {
  const key = pin.get('key');
  if (key === 'start') { return -Infinity; }
  return key === 'end' ? Infinity : pin.get('number') || 0;
};

// the box of a pin around its spot
const pinBox = ([dx, dy, radius]) => [dx - radius, dy - radius, dx + radius, dy + radius];

/* Every shown pin card, in order along the route, each kept clear of the
 * route, every pin and the cards placed before it
 */
function placeTips(map) {
  const pins = map.get('avalanchePins')?.getSource().getFeatures() || [];
  if (!map.isRendered() || !pins.some((pin) => pin.tip.getPosition())) { return; }

  const pixel = (coordinate) => map.getPixelFromCoordinate(coordinate);
  const route = routeFeature(map).getGeometry().getCoordinates().map(pixel);
  const extents = (pin) => PIN_EXTENTS[isMidpoint(pin.get('key')) ? 'mid' : pin.get('key')];
  const points = pins.map((pin) => {
    const [ x, y ] = pixel(pin.getGeometry().getCoordinates());
    const [ dx, dy, radius ] = extents(pin);
    return [ x + dx, y + dy, radius ];
  });
  const boxes = [];
  const getAvoided = () => ({ lines: [route], points, boxes });

  pins.sort((a, b) => pinRank(a) - pinRank(b)).forEach((pin) => {
    const coordinate = pin.tip.getPosition();
    if (!coordinate) { return; }

    const box = placeCallout(map, pin.tip, coordinate, { marker: pinBox(extents(pin)), getAvoided });
    if (box) { boxes.push(box); }
  });
}

/* A pin's own card while its area is edited, beside the pin and moving with
 * it.  `dragged` hides it until the pin is dropped, as the pin could go under
 * it.  Every card is placed again as one moves or its content changes.
 * `raised` puts it above the others
 */
function PinTip({ map, pin, raised, dragged, ...props }) {
  const overlay = pin.tip;

  useEffect(() => {
    const geometry = pin.getGeometry();
    const anchor = () => pin.get('dragStartCoordinate') || geometry.getCoordinates();
    const place = () => placeTips(map);
    const follow = () => {
      const position = overlay.getPosition();
      if (position && coordsMatch(anchor(), position)) { return; }
      overlay.setPosition(anchor());
      place();
    };

    overlay.setPosition(anchor());
    place();
    geometry.on('change', follow);
    const resizeObserver = new ResizeObserver(place);
    resizeObserver.observe(overlay.getElement());
    return () => {
      geometry.un('change', follow);
      resizeObserver.disconnect();
      overlay.setPosition(undefined);
    };
  }, [map, pin, overlay]);

  // OpenLayers wraps the overlay element
  useEffect(() => {
    overlay.getElement().parentElement.style.zIndex = raised ? '1' : '';
  }, [overlay, raised]);

  useEffect(() => {
    if (!dragged) { return; }

    const card = overlay.getElement().parentElement;
    card.style.visibility = 'hidden';
    return () => {
      card.style.visibility = '';
      // where the pin was dropped, before its spot is checked
      if (!overlay.getPosition()) { return; }
      overlay.setPosition(pin.getGeometry().getCoordinates());
      placeTips(map);
    };
  }, [map, pin, overlay, dragged]);

  return <MapCallout overlay={overlay} {...props} />;
}

/* `filter` and `visible` as in the other Map settings layers.  `canEdit` turns on
 * the right-click menu, which the page asks for through the layer's
 * `contextMenu(e)`, and `onSelect(null)` hides the page's callout when the
 * menu or the editor takes over the selection.  Each pin has its own card.
 * `saving` holds the pins, with no right-click menu, while the area is saved.
 */
export default function SetupAvalancheAreasLayer({
  areas, editor, dispatch, filter, visible = true, canEdit = false, saving = false, onSelect,
}) {
  const { setAlertContext, setHint } = use(AlertContext);
  const { map } = use(MapContext);
  const storeDispatch = useDispatch();
  const boundaries = useSelector(selectAllServiceAreaBoundaries);

  const [ deleting, setDeleting ] = useState(null);
  // the pins with their cards, and the one under the pointer, by editor key,
  // and whether a pin is pressed or dragged
  const [ pins, setPins ] = useState({});
  const [ hovered, setHovered ] = useState(null);
  const draggingRef = useRef(false);
  // the one dragged away from its spot, by editor key
  const [ dragged, setDragged ] = useState(null);
  // a new end's spinner card, once its road is found, while its route is checked
  const [ endPending, setEndPending ] = useState(false);
  // the pointer left the map during a drag, so the drop ends the hover
  const leftRef = useRef(false);

  // current values for map event handlers registered once
  const editorRef = useRef(editor);
  const dispatchRef = useRef(dispatch);
  const activeRef = useRef(visible && canEdit);
  const onSelectRef = useRef(onSelect);
  const savingRef = useRef(saving);
  const boundariesRef = useRef(boundaries);
  editorRef.current = editor;
  dispatchRef.current = dispatch;
  activeRef.current = visible && canEdit;
  onSelectRef.current = onSelect;
  savingRef.current = saving;
  boundariesRef.current = boundaries;

  const featuresRef = useRef({});  // area features by area id
  const pinsRef = useRef({});  // pins by editor key

  // lookup tokens: the latest road and reference lookups by editor key, the
  // latest route request, and the new end being checked
  const tokenRef = useRef(0);
  const lookupsRef = useRef({});
  const nearbyRef = useRef({});
  const routeRef = useRef(0);
  const endCheckRef = useRef(null);
  // a new start's lookup, resolving to its location, or null if it failed
  const startRef = useRef(null);
  // the accepted route measured for the pin being dragged
  const dragRef = useRef(null);
  // the area's roads in the view they were looked up for
  const roadRef = useRef(null);
  // the Ministry routes near start and end, with the spot they were found for
  const routesRef = useRef({});
  // the latest area read again before Edit or Delete
  const fetchRef = useRef(0);

  /* Helpers */
  const getPin = (key) => pinsRef.current[key];

  const setDrag = (on) => {
    draggingRef.current = on;
  };

  const setDraggable = (pin, canDrag) => {
    pin.set('canDrag', canDrag);
    pin.set('cursor', canDrag ? 'grab' : 'pointer');
  };

  // a new pin stays put until its spot is accepted
  const addPin = (key, coordinate, number, canDrag = false) => {
    const pin = new RideFeature({
      styles: pinStyles(key, number),
      geometry: new Point(coordinate),
      isVisible: true,
      cursor: canDrag ? 'grab' : 'pointer',
      canDrag,
      type: 'avalanche pin',
      key,
      number,
    });
    pin.dragMove = (coords) => dragMove(pin, coords);
    pin.dragEnd = (coords, e) => dragEndHandler(e, pin);

    // the shared hover sets 'hovered', and the shared Drag sets the start
    // coordinate when the pin is pressed
    pin.on('change:hovered', () => {
      if (getPin(key) !== pin) { return; }
      const on = !!pin.get('hovered');
      // ready for a drag
      if (on && pin.get('canDrag')) { findRoad(); }
      setHovered((current) => {
        if (on) { return key; }
        return current === key ? null : current;
      });
      dispatchRef.current({ type: 'update linked', key, value: on });
    });
    pin.on('change:dragStartCoordinate', () => {
      if (pin.get('dragStartCoordinate')) { setDrag(true); }
    });

    // its card, shown while its point is edited; the pointer goes through it
    // to the map, by the wrapper OpenLayers puts around it
    pin.tip = new Overlay({ element: document.createElement('div'), stopEvent: false });
    pin.tip.getElement().className = 'mapsetup-callout';
    pin.tip.getElement().parentElement.style.pointerEvents = 'none';
    map.addOverlay(pin.tip);

    pinsRef.current[key] = pin;
    setPins((current) => ({ ...current, [key]: pin }));
    map.get('avalanchePins').getSource().addFeature(pin);
    return pin;
  };

  const removePin = (key) => {
    const pin = getPin(key);
    if (!pin) { return; }

    map.get('avalanchePins').getSource().removeFeature(pin);
    map.removeOverlay(pin.tip);
    delete pinsRef.current[key];
    setPins((current) => {
      const next = { ...current };
      delete next[key];
      return next;
    });
    setHovered((current) => (current === key ? null : current));
  };

  // lng/lat coordinates, or the accepted route
  const showRoute = (coords = editorRef.current.route) => {
    routeFeature(map).getGeometry().setCoordinates(coords.map((pair) => ll2g(pair)));
  };

  // also drops every lookup still running
  const clearPins = () => {
    lookupsRef.current = {};
    nearbyRef.current = {};
    routeRef.current += 1;
    endCheckRef.current = null;
    startRef.current = null;
    dragRef.current = null;
    roadRef.current = null;
    routesRef.current = {};
    setDrag(false);
    setEndPending(false);

    Object.keys(pinsRef.current).forEach(removePin);
    showRoute([]);
  };

  // current pin helpers, for the effects below
  const helpersRef = useRef();
  helpersRef.current = { getPin, removePin, clearPins };

  const isCurrent = (key, token) => lookupsRef.current[key] === token;

  /* Snap a pin's spot to a road and look up its road, as for event pins,
   * keeping to the area's roads where they are given, and for start and end, the
   * Ministry routes near it and near `other`, the other end's lng/lat when it
   * has one.  Returns the location, the snapped coordinate and those routes,
   * or null once a later lookup for the same key, or closing the editor, has
   * replaced this one.
   */
  const locate = async (key, coordinate, road, other) => {
    const token = ++tokenRef.current;
    lookupsRef.current[key] = token;
    dispatchRef.current({ type: 'update lookup', key, value: true });

    try {
      const snapped = (road?.lines && snapToAreaRoad(road.lines, coordinate))
        || snapToRoad(coordinate, map.getPixelFromCoordinate(coordinate), map)
        || coordinate;
      const [ lng, lat ] = g2ll(snapped);
      const onRoad = road && ((properties) => {
        const { name } = pinLocation({}, properties);
        return road.names.some((each) => sameRoadName(name, each));
      });
      // midpoints are kept to the route between start and end
      const ministry = !isMidpoint(key);
      const [ timezone, { properties, closest }, routes, otherRoutes ] = await Promise.all([
        get(`${API_HOST}/api/timezone`, { lat, lng }),
        getDRA(snapped, null, map, undefined, onRoad),
        ministry && ministryRoutes([lng, lat]),
        ministry && other && routesAt(key === 'start' ? 'end' : 'start', other),
      ]);
      if (!isCurrent(key, token)) { return null; }

      const coords = closest ? closest.geometry.coordinates : [lng, lat];
      if (ministry) { routesRef.current[key] = { coords, routes }; }
      const location = pinLocation({
        name: 'pending',
        pending: true,
        nearbyPending: false,
        nearbyError: '',
        coords,
        candidates: [],
      }, properties, timezone);
      return { location, coordinate: ll2g(coords), token, routes, otherRoutes };

    } catch (error) {
      if (!isCurrent(key, token)) { return null; }
      throw error;

    } finally {
      if (isCurrent(key, token)) {
        dispatchRef.current({ type: 'update lookup', key, value: false });
      }
    }
  };

  // the Ministry routes near a start or end at a lng/lat point, looked up
  // again only once it has moved
  const routesAt = async (key, coords) => {
    const cached = routesRef.current[key];
    if (cached && coordsMatch(cached.coords, coords)) { return cached.routes; }

    const routes = await ministryRoutes(coords);
    routesRef.current[key] = { coords, routes };
    return routes;
  };

  /* The route between two lng/lat points: empty when none is found, and
   * undefined once a later request has replaced this one.
   *
   * Routed both ways, keeping the shorter, as getNonDirectionalRoute does: on
   * a divided highway a pin can snap to the carriageway running the other
   * way, and the router then drives away from the other pin to turn around.
   * A line found from `to` is reversed so it still runs from `from`.
   */
  const route = async (from, to) => {
    const token = ++routeRef.current;
    dispatchRef.current({ type: 'update lookup', key: 'route', value: true });

    try {
      const results = await Promise.allSettled([getRoute(from, to), getRoute(to, from)]);
      if (token !== routeRef.current) { return undefined; }
      return shorterRoute(results);

    } catch (error) {
      if (token !== routeRef.current) { return undefined; }
      throw error;

    } finally {
      if (token === routeRef.current) {
        dispatchRef.current({ type: 'update lookup', key: 'route', value: false });
      }
    }
  };

  // reference locations for an accepted point on a road, until it moves again
  const findNearby = (key, location) => {
    const token = ++tokenRef.current;
    nearbyRef.current[key] = token;
    if (location.name === 'error') { return; }

    const current = () => nearbyRef.current[key] === token;
    const pending = new Set();
    // a source that fails is among the answers
    void getNearby(`set ${key}`, location, (action) => {
      if (!current()) { return; }
      if (action.type === 'add to pending') {
        pending.add(action.value);
      } else if (!pending.delete(action.source)) {
        return; // timed out
      }
      dispatchRef.current(action);
    });

    setTimeout(() => {
      if (!current()) { return; }
      pending.forEach((source) => {
        dispatchRef.current({ type: 'add candidates', subkey: key, value: [], source });
      });
      pending.clear();
    }, NEARBY_TIMEOUT_MS);
  };

  // the pin's new spot, once it has passed the checks; the start stays put
  // while an end is checked
  const accept = (key, pin, { location, coordinate }) => {
    clearToast();
    pin.getGeometry().setCoordinates(coordinate);
    setDraggable(pin, !(key === 'start' && endCheckRef.current));
    dispatchRef.current({ type: 'update location', key, value: location });
    findNearby(key, location);
  };

  const lookupFailed = (error) => {
    console.error(error);
    setAlertContext({ message: LOOKUP_FAILED_MESSAGE });
  };

  // a step that worked clears the toast left from an earlier one
  const clearToast = () => {
    setAlertContext(withoutToast);
  };

  // the server needs the start in a service area; not checked until the areas load
  const inServiceArea = (location) => (
    !Object.keys(boundariesRef.current).length || !!areaAt(boundariesRef.current, location.coords)
  );

  /* Check a placed pin: on a road, a start in a service area, start and end
   * on a Ministry road and on a Ministry highway with each other, as
   * chain-ups take theirs, and for midpoints, on the route between start and
   * end.  Shows a toast and returns false when it isn't.
   */
  const isValidPlacement = (key, { location, routes, otherRoutes }) => {
    const { points, route: line } = editorRef.current;

    // one message for every midpoint rule
    if (isMidpoint(key)) {
      if (!hasRoad(location) || line.length < 2 ||
          distanceFromRoute(location.coords, line) > MIDPOINT_TOLERANCE_METRES) {
        setAlertContext({ message: midpointMessage(points.start?.location?.name) });
        return false;
      }
      return true;
    }

    if (!hasRoad(location)) {
      setAlertContext({ message: NO_ROAD_MESSAGE });
      return false;
    }
    if (key === 'start' && !inServiceArea(location)) {
      setAlertContext({ message: NO_SERVICE_AREA_MESSAGE });
      return false;
    }
    if (!routes.length) {
      setAlertContext({ message: NOT_MINISTRY_MESSAGE });
      return false;
    }
    if (otherRoutes && !routes.some((id) => otherRoutes.includes(id))) {
      setAlertContext({ message: SAME_ROAD_MESSAGE });
      return false;
    }
    return true;
  };

  /* Order the points along the route after a midpoint is placed, and return
   * the new order.  The midpoint's location is passed in, as editor state may
   * not have caught up yet.
   */
  const reorder = (key, location) => {
    const current = editorRef.current;
    const order = current.order.includes(key)
      ? current.order
      : [...current.order.slice(0, -1), key, ...current.order.slice(-1)];
    if (current.route.length < 2) { return order; }

    const editor = {
      ...current,
      order,
      points: { ...current.points, [key]: { ...current.points[key], key, location } },
    };
    const ordered = orderPoints(editor, current.route);
    dispatchRef.current({ type: 'update order', value: ordered });
    return ordered;
  };

  /* Positions along the accepted route of a dragged pin and the points either
   * side of it, measured again only when the route or points change.  Pins
   * are measured where they are drawn, which for a dropped pin still being
   * looked up is its new spot.
   */
  const measureDrag = (pin) => {
    const { order, points, route } = editorRef.current;
    const cached = dragRef.current;
    if (cached?.pin === pin && cached.route === route && cached.points === points) { return cached; }

    const line = turf.lineString(route);
    const placed = order.filter((key) => points[key]?.location?.coords);
    const index = placed.indexOf(pin.get('key'));
    const drawn = (key) => {
      const other = getPin(key);
      if (other === pin) { return pin.get('dragStartCoordinate') || pin.getGeometry().getCoordinates(); }
      return other?.getGeometry().getCoordinates();
    };
    const position = (key) => {
      if (!key) { return undefined; }
      const coordinate = drawn(key);
      return positionOnRoute(coordinate ? g2ll(coordinate) : points[key].location.coords, line);
    };

    dragRef.current = {
      pin,
      route,
      points,
      line,
      length: turf.length(line, { units: 'meters' }),
      own: position(placed[index]),
      previous: index > 0 ? position(placed[index - 1]) : undefined,
      next: index >= 0 ? position(placed[index + 1]) : undefined,
      start: position('start'),
      end: position('end'),
    };
    return dragRef.current;
  };

  /* The roads of an area with a route, the start's and the end's, looked up
   * in view when not already found for this view, so a dragged pin stays on
   * them rather than taking a crossing road.  `lines` is undefined while they
   * are looked up, and null if they can't be found.  Returns nothing for a
   * lone start.
   */
  const findRoad = () => {
    const { points, route } = editorRef.current;
    const start = points.start?.location;
    if (!hasRoad(start) || !points.end?.location?.coords || route.length < 2) { return null; }

    // where highways share a road, start and end may be on differently named ones
    const names = [...new Set([start, points.end.location].filter(hasRoad).map(({ name }) => name))];
    const extent = map.getView().calculateExtent(map.getSize());
    const cached = roadRef.current;
    if (cached?.names.join('|') === names.join('|') && containsExtent(cached.extent, extent)) { return cached; }

    const road = { names, extent, lines: undefined };
    roadRef.current = road;
    getDRASegments(extent, `(${names.map(roadFilter).join(' OR ')})`).then((features) => {
      const lines = (features || [])
        .filter((feature) => {
          const { name } = pinLocation({}, feature.properties);
          return names.some((each) => sameRoadName(name, each));
        })
        .flatMap(({ geometry }) => (geometry.type === 'MultiLineString' ? geometry.coordinates : [geometry.coordinates]))
        .map((line) => line.filter((pair, ii) => ii < 1 || !coordsMatch(pair, line[ii - 1])))
        .filter((line) => line.length > 1);
      road.lines = lines.length ? turf.multiLineString(lines) : null;

    }).catch((error) => {
      console.error(error);
      road.lines = null;
    });
    return road;
  };

  // the nearest spot on the area's roads within snapping distance, or null
  const snapToAreaRoad = (lines, coordinate) => {
    const view = map.getView();
    const resolution = getPointResolution(view.getProjection(), view.getResolution(), coordinate, 'm');
    const nearest = turf.nearestPointOnLine(lines, turf.point(g2ll(coordinate)), { units: 'meters' });
    return nearest.properties.dist <= SNAP_TOLERANCE * resolution ? ll2g(nearest.geometry.coordinates) : null;
  };

  /* Where start or end goes past the route: the nearest spot on the area's
   * roads, or on any road until they are found
   */
  const snapPastRoute = (coordinate, pixel) => {
    const lines = findRoad()?.lines;
    return lines ? snapToAreaRoad(lines, coordinate) : snapToRoad(coordinate, pixel, map);
  };

  /* Where a dragged pin goes: a lone start to any road, a midpoint along the
   * route, and start or end to the area's roads.  Pins stop short of their
   * neighbours, and start and end stay over 300m apart.  An inward drag of
   * start or end shortens the line drawn; an outward one leaves it until the
   * drop is routed.  Returns nothing to leave the pin where it is.
   */
  const dragMove = (pin, coordinate) => {
    const key = pin.get('key');
    const { points, route } = editorRef.current;
    // held while saving, so the area saved is the one on the map
    if (getPin(key) !== pin || savingRef.current) { return null; }
    setDragged(key);

    const pixel = map.getPixelFromCoordinate(coordinate);
    if (!points.end?.location?.coords || route.length < 2) {
      return snapToRoad(coordinate, pixel, map);
    }

    const drag = measureDrag(pin);
    const view = map.getView();
    const resolution = getPointResolution(view.getProjection(), view.getResolution(), coordinate, 'm');
    const [ low, high ] = dragRange(key, drag, DRAG_GAP_PIXELS * resolution);

    const clamp = (position) => Math.min(Math.max(position, low), high);
    const along = (position) => ll2g(turf.along(drag.line, position, { units: 'meters' }).geometry.coordinates);

    if (isMidpoint(key)) {
      return along(clamp(positionOnRoute(g2ll(coordinate), drag.line)));
    }

    // past its end of the route, start or end snaps to its road and the line
    // waits for the drop; otherwise it slides along the route
    const target = positionOnRoute(g2ll(coordinate), drag.line);
    const outward = (position) => (key === 'start' ? position < 1 : position > drag.length - 1);
    if (outward(target)) {
      const snapped = snapPastRoute(coordinate, pixel);
      if (snapped && outward(positionOnRoute(g2ll(snapped), drag.line))) {
        showRoute();
        return snapped;
      }
    }

    const position = clamp(target);
    const [ from, to ] = key === 'start' ? [position, drag.length] : [0, position];
    if (to > from) {
      showRoute(turf.lineSliceAlong(drag.line, from, to, { units: 'meters' }).geometry.coordinates);
    }
    return along(position);
  };

  /* Dropping a dragged pin.  Start and end are routed again, with the other
   * end held still meanwhile, and every point is checked against the route.
   * The pin goes back if the spot isn't valid or can't be checked.
   */
  const dragEndHandler = async (e, pin) => {
    const key = pin.get('key');
    const from = pin.get('dragStartCoordinate');
    pin.unset('dragStartCoordinate', true);
    dragRef.current = null;
    setDrag(false);
    setDragged(null);
    if (leftRef.current) { unhoverPin(map); }
    const previous = editorRef.current.points[key]?.location;
    if (!previous?.coords || getPin(key) !== pin) { return; }

    // the pin only moves once dragged, so this was a click
    if (from && coordsMatch(from, pin.getGeometry().getCoordinates())) {
      showRoute();
      return;
    }

    await dropPin(key, pin, previous);
  };

  // the other end's pin and lng/lat, for a start or end whose other end is placed
  const otherEnd = (key) => {
    const otherKey = key === 'start' ? 'end' : 'start';
    const other = !isMidpoint(key) && editorRef.current.points[otherKey]?.location?.coords && getPin(otherKey);
    return { other, otherCoords: other && editorRef.current.points[otherKey].location.coords };
  };

  // a dropped start or end routed again to the other end; its road isn't
  // settled until it is routed
  const rerouteDrop = (key, coords, otherCoords) => {
    dispatchRef.current({ type: 'update lookup', key, value: true });
    return key === 'start' ? route(coords, otherCoords) : route(otherCoords, coords);
  };

  // a dragged pin moved to a new spot, from its accepted location `previous`
  const dropPin = async (key, pin, previous) => {
    const revert = () => {
      pin.getGeometry().setCoordinates(ll2g(previous.coords));
      showRoute();
    };
    const { other, otherCoords } = otherEnd(key);
    if (other) { setDraggable(other, false); }

    // locate sets the key's token before its first await
    const lookup = locate(key, pin.getGeometry().getCoordinates(), findRoad(), otherCoords);
    const token = lookupsRef.current[key];

    try {
      const found = await lookup;
      if (!found || getPin(key) !== pin) { return; }

      if (!isValidPlacement(key, found)) {
        revert();
        return;
      }

      let line = editorRef.current.route;
      if (other) {
        line = await rerouteDrop(key, found.location.coords, otherCoords);
        if (!line || !isCurrent(key, token) || getPin(key) !== pin) { return; }
      }
      finishDrop(key, pin, found, line, !!other, revert);

    } catch (error) {
      if (!isCurrent(key, token) || getPin(key) !== pin) { return; }
      lookupFailed(error);
      revert();

    } finally {
      // a later drag of this pin releases the other end itself
      if (other && isCurrent(key, token)) {
        dispatchRef.current({ type: 'update lookup', key, value: false });
        setDraggable(other, true);
      }
    }
  };

  /* A dropped pin's new spot checked against its route, `rerouted` for start
   * or end, and accepted if it passes; otherwise the pin goes back
   */
  const finishDrop = (key, pin, found, line, rerouted, revert) => {
    if (rerouted && !line.length) {
      lookupFailed(new Error('No route between the start and end points'));
      revert();
      return;
    }

    // order, 300m and midpoints, once there is an end
    const { order, points } = editorRef.current;
    if (points.end?.location?.coords && line.length > 1) {
      const coords = order
        .filter((k) => k === key || points[k]?.location?.coords)
        .map((k) => (k === key ? found.location.coords : points[k].location.coords));
      // named for the start's road, as everywhere else
      const road = key === 'start' ? found.location.name : points.start?.location?.name;
      const problem = routeProblem(coords, line, road);
      if (problem) {
        setAlertContext({ message: problem });
        revert();
        return;
      }
    }

    if (rerouted) { dispatchRef.current({ type: 'update route', value: line }); }
    accept(key, pin, found);
  };

  // select an area, or nothing, without the page's tooltip
  const selectArea = (feature) => {
    onSelectRef.current?.(null);
    selectFeature(map, feature);
  };

  /* Context menu actions */
  const newStart = async (coordinate) => {
    selectArea(null);
    clearToast();
    dispatchRef.current({ type: 'new' });
    const pin = addPin('start', coordinate);

    const lookup = locate('start', coordinate);
    const placed = lookup.then((found) => (
      hasRoad(found?.location) && inServiceArea(found.location) && found.routes.length ? found.location : null
    ), () => null);
    startRef.current = placed;

    try {
      const found = await lookup;
      if (!found || getPin('start') !== pin) { return; }
      if (!isValidPlacement('start', found)) {
        dispatchRef.current({ type: 'close' });
        return;
      }
      accept('start', pin, found);

    } catch (error) {
      if (getPin('start') !== pin) { return; }
      lookupFailed(error);
      dispatchRef.current({ type: 'close' });

    } finally {
      if (startRef.current === placed) { startRef.current = null; }
    }
  };

  /* The end has no point until it is on the start's road and routed; its pin
   * waits where it was placed while its road is found, then on the road with
   * a spinner while it is routed, and goes if the spot is refused.
   * No other end can be chosen and the start stays put.
   */
  const newEnd = async (coordinate) => {
    const startPin = getPin('start');
    if (!startPin) { return; }

    const check = Symbol('end');
    endCheckRef.current = check;
    setDraggable(startPin, false);
    const pin = addPin('end', coordinate);
    let placed = false;

    try {
      // wait for a new start's road
      const startLocation = startRef.current
        ? await startRef.current
        : editorRef.current.points.start?.location;
      const start = startLocation?.coords;
      if (!start || endCheckRef.current !== check) { return; }

      const found = await locate('end', coordinate, undefined, start);
      if (!found) { return; }
      if (!isValidPlacement('end', found)) { return; }
      pin.getGeometry().setCoordinates(found.coordinate);
      setEndPending(true);

      const line = await route(start, found.location.coords);
      if (!line || !isCurrent('end', found.token)) { return; }
      if (!line.length) {
        lookupFailed(new Error('No route between the start and end points'));
        return;
      }

      // at least 300m along the road
      const problem = routeProblem([start, found.location.coords], line, startLocation.name);
      if (problem) {
        setAlertContext({ message: problem });
        return;
      }

      clearToast();
      dispatchRef.current({ type: 'add point', key: 'end', location: found.location });
      dispatchRef.current({ type: 'update route', value: line });
      dispatchRef.current({ type: 'update mode', value: 'open' });
      setDraggable(pin, true);
      findNearby('end', found.location);
      placed = true;

    } catch (error) {
      if (endCheckRef.current !== check) { return; }
      lookupFailed(error);

    } finally {
      if (endCheckRef.current === check) {
        endCheckRef.current = null;
        setDraggable(startPin, true);
        setEndPending(false);
        if (!placed) {
          removePin('end');
          dispatchRef.current({ type: 'update linked', key: 'end', value: false });
        }
      }
    }
  };

  const addMidpoint = async (coordinate) => {
    // a menu opened before Publish can outlast it
    if (savingRef.current || editorRef.current.mode !== 'open') { return; }
    const key = `mid${editorRef.current.nextMid}`;
    dispatchRef.current({ type: 'add point', key });
    // ordered along the route where it was clicked, until its spot is accepted
    const order = reorder(key, { coords: g2ll(coordinate) });
    const pin = addPin(key, coordinate, order.filter(isMidpoint).indexOf(key) + 1);

    const discard = () => {
      removePin(key);
      dispatchRef.current({ type: 'remove point', key });
    };

    try {
      const found = await locate(key, coordinate);
      if (!found || getPin(key) !== pin) { return; }

      if (!isValidPlacement(key, found)) {
        discard();
        return;
      }
      accept(key, pin, found);
      reorder(key, found.location);

    } catch (error) {
      if (getPin(key) !== pin) { return; }
      lookupFailed(error);
      discard();
    }
  };

  const cancelNew = () => {
    clearToast();
    dispatchRef.current({ type: 'close' });
  };

  /* The area as saved now, so its lock is current.  Null when it has been
   * deleted or is locked, both with a toast, and when the answer comes after
   * another Edit or Delete, or once the editor or Type has changed.
   */
  const currentArea = async (area) => {
    const token = ++fetchRef.current;
    const result = await storeDispatch(fetchAvalancheArea(area.id));
    if (token !== fetchRef.current || editorRef.current.mode || !activeRef.current) { return null; }
    // skipped while a save or delete runs
    if (result.meta.condition) { return null; }

    if (result.payload?.status === 404) {
      setAlertContext({ message: DELETED_MESSAGE });
      return null;
    }
    // the copy already loaded, if the area could not be read
    if (result.error) { console.error(result.payload || result.error); }
    const current = result.error ? area : result.payload;

    if (current.has_active_events) {
      setAlertContext({ message: LOCKED_MESSAGE });
      return null;
    }
    return current;
  };

  const editArea = async (saved) => {
    const area = await currentArea(saved);
    if (!area) { return; }

    clearToast();
    selectArea(null);
    dispatchRef.current({ type: 'edit', value: area });
    area.points.forEach((point, ii) => {
      addPin(pointKey(ii, area.points.length), ll2g(point.location.coords), ii, true);
    });
  };

  const confirmDelete = async (saved) => {
    const area = await currentArea(saved);
    if (area) { setDeleting(area); }
  };

  const deleteArea = (area) => {
    setDeleting(null);
    selectArea(null);

    storeDispatch(deleteAvalancheArea(area.id)).then((result) => {
      if (result.error) {
        throw result;
      }

      setAlertContext({ type: 'success', message: 'Avalanche area successfully deleted' });

    }).catch((error) => {
      if (error.payload?.data?.error === 'has_active_events') {
        setAlertContext({ message: LOCKED_MESSAGE });
        storeDispatch(fetchAvalancheArea(area.id));
      } else if (error.payload?.status === 404) {
        setAlertContext({ message: DELETED_MESSAGE });
      } else {
        console.error(error);
        setAlertContext({ message: 'Avalanche area delete unsuccessful' });
      }
    });
  };

  /* On the route, within the road tolerance, and strictly between start and
   * end along it
   */
  const isBetweenEnds = (coordinate) => {
    const { points, route: line } = editorRef.current;
    const start = points.start?.location?.coords;
    const end = points.end?.location?.coords;
    if (!start || !end || line.length < 2) { return false; }

    const view = map.getView();
    const resolution = getPointResolution(view.getProjection(), view.getResolution(), coordinate, 'm');
    const coords = g2ll(coordinate);
    if (distanceFromRoute(coords, line) > ROAD_TOLERANCE * resolution) { return false; }

    const route = turf.lineString(line);
    const position = positionOnRoute(coords, route);
    return positionOnRoute(start, route) < position && position < positionOnRoute(end, route);
  };

  // the start is placed or still being looked up, and no end is being checked
  const canAddEnd = (editor) => !endCheckRef.current && !editor.lookups.route && (
    !!startRef.current || (!!editor.points.start?.location?.coords && !editor.lookups.start)
  );

  // menu rows with nothing edited: an area's, or a new start on a road
  // Whether the start would snap to an area that the filters hide
  const isOnHiddenArea = (e) => Object.values(featuresRef.current).some((feature) => {
    if (feature.get('visible')) { return false; }
    const [x, y] = e.map.getPixelFromCoordinate(feature.getGeometry().getClosestPoint(e.coordinate));
    return Math.hypot(x - e.pixel[0], y - e.pixel[1]) <= ROAD_REACH;
  });

  const areaItems = (e, coordinate, area) => {
    if (area) {
      selectArea(area);
      return [{
        label: 'Edit avalanche area',
        icon: faPencil,
        action: () => editArea(area.get('avalancheArea')),
      }, {
        label: 'Delete avalanche area',
        icon: faTrashCan,
        action: () => confirmDelete(area.get('avalancheArea')),
      }];
    }
    // A new area can't start there, and only the server would say so
    if (isOnHiddenArea(e)) {
      setAlertContext({ type: 'info', message: HIDDEN_AREA_MESSAGE });
      return [];
    }
    if (isOnRoad(e.map, e.pixel)) {
      return [{ label: 'New avalanche area start', icon: faCircleDot, action: () => newStart(coordinate) }];
    }
    return [];
  };

  // menu rows on a road while a new area has only its start
  const endItems = (e, coordinate, pin, canEnd) => {
    if (!isOnRoad(e.map, e.pixel)) { return []; }

    const items = [];
    if (!pin && canEnd) {
      items.push({ label: 'New avalanche area end', icon: faLocationDot, action: () => newEnd(coordinate) });
    }
    items.push({ label: 'Cancel new avalanche area', icon: faXmark, action: cancelNew });
    return items;
  };

  // a midpoint between the ends, or why there can't be one. Also where the pin of an end reaches,
  // as on a short area those two cover most of the line
  const midpointItems = (coordinate, editor) => {
    if (isBetweenEnds(coordinate)) {
      return [{ label: 'Add avalanche midpoint', icon: faPlus, action: () => addMidpoint(coordinate) }];
    }
    setAlertContext({ message: midpointMessage(editor.points.start?.location?.name) });
    return [];
  };

  // the menu rows for a right-click on the map, by editor mode; none for no menu
  const contextHandler = (e) => {
    if (!activeRef.current || savingRef.current) { return []; }

    const editor = editorRef.current;
    const coordinate = e.coordinate;
    const pixel = e.pixel;

    const found = featuresAtPixel(e.map, pixel, (layer) => layer.listenForClicks);
    const pins = found.filter((feature) => feature.get('type') === 'avalanche pin');
    const pin = pins[0];
    const area = found.find((feature) => feature.get('type') === 'avalanche area') ||
      found.find((feature) => feature.get('type') === 'avalanche area marker')?.get('line');

    const canEnd = canAddEnd(editor);
    const canMid = canAddMidpoint(editor);

    const items = [];
    if (!editor.mode) {
      items.push(...areaItems(e, coordinate, area));
    } else if (editor.mode === 'start') {
      items.push(...endItems(e, coordinate, pin, canEnd));
    // pins are dragged, not added to; a midpoint pin is already between the ends. It can lie
    // under the pin of an end
    } else if (canMid && !pins.some((feature) => isMidpoint(feature.get('key')))) {
      items.push(...midpointItems(coordinate, editor));
    }

    return items;
  };

  /* Effects */
  // the page asks the layer for its right-click menu
  useEffect(() => {
    if (map) { addAvalancheAreasLayer(map).contextMenu = contextHandler; }
  });

  // set up layers once per map
  useEffect(() => {
    if (!map) { return; }

    addAvalancheAreasLayer(map);
    addMarkersLayer(map);
    addRouteLayer(map);
    addPinsLayer(map);

    // pin cards follow the map, what opens over it, and the route but not while a pin is dragged
    const place = () => placeTips(map);
    const placeForRoute = () => { if (!draggingRef.current) { placeTips(map); } };
    const route = routeFeature(map).getGeometry();
    map.on(['change:size', 'moveend', 'change:covers'], place);
    route.on('change', placeForRoute);

    // the pointer left the map from a pin, e.g. for the side panel
    const leave = () => {
      leftRef.current = draggingRef.current;
      if (!draggingRef.current) { unhoverPin(map); }
    };
    const enter = () => { leftRef.current = false; };
    const viewport = map.getViewport();
    viewport.addEventListener('pointerleave', leave);
    viewport.addEventListener('pointerenter', enter);
    return () => {
      map.un(['change:size', 'moveend', 'change:covers'], place);
      route.un('change', placeForRoute);
      viewport.removeEventListener('pointerleave', leave);
      viewport.removeEventListener('pointerenter', enter);
    };
  }, [map]);

  useEffect(() => {
    map?.get('avalancheAreas')?.setVisible(visible);
    map?.get('avalancheMarkers')?.setVisible(visible);
  }, [map, visible]);

  // a new area's next step, until its first midpoint; gone with the page
  const hint = (() => {
    if (!visible || !canEdit) { return null; }
    if (editor.mode === 'start') { return END_HINT; }
    if (editor.mode === 'open' && !editor.id && !editor.midpointAdded) { return MIDPOINT_HINT; }
    return null;
  })();
  useEffect(() => { setHint(hint); }, [hint, setHint]);
  useEffect(() => () => setHint(null), [setHint]);

  // answers still on their way when the page goes are not wanted
  useEffect(() => () => {
    lookupsRef.current = {};
    nearbyRef.current = {};
    routeRef.current += 1;
    endCheckRef.current = null;
    startRef.current = null;
    dragRef.current = null;
    roadRef.current = null;
    fetchRef.current += 1;
  }, []);

  // an area read for Edit or Delete is not wanted once the editor changes
  useEffect(() => { fetchRef.current += 1; }, [editor.mode]);

  // areas highlight on hover only while nothing is edited
  useEffect(() => {
    if (!map) { return; }

    addAvalancheAreasLayer(map).listenForHover = !editor.mode;
    addMarkersLayer(map).listenForHover = !editor.mode;
    if (editor.mode && map.hoveredFeature?.get('type')?.startsWith('avalanche area')) {
      map.hoveredFeature.set('hovered', false);
      map.hoveredFeature = null;
    }
  }, [map, editor.mode]);

  // draw areas and their markers, hiding those filtered out and the one being
  // edited
  useEffect(() => {
    if (!map) { return; }

    const source = addAvalancheAreasLayer(map).getSource();
    const ids = new Set();

    areas.forEach((area) => {
      ids.add(area.id);
      const coords = area.geometry.coordinates.map((pair) => ll2g(pair));

      let feature = featuresRef.current[area.id];
      if (!feature) {
        feature = new RideFeature({
          styles: avalancheAreaStyles,
          geometry: new LineString(coords),
          type: 'avalanche area',
          isVisible: true,
        });
        feature.marker = new RideFeature({
          styles: avalancheMarkerStyles,
          type: 'avalanche area marker',
          line: feature,
          isVisible: true,
        });
        featuresRef.current[area.id] = feature;
        source.addFeature(feature);
      } else {
        feature.getGeometry().setCoordinates(coords);
      }

      feature.set('avalancheArea', area);
      feature.set('visible', (!filter || filter(area)) && area.id !== editor.id);
    });

    Object.entries(featuresRef.current).forEach(([id, feature]) => {
      if (ids.has(id)) { return; }

      if (map.selectedFeature === feature) { selectFeature(map, null); }
      source.removeFeature(feature);
      delete featuresRef.current[id];
    });

    const markers = addMarkersLayer(map).getSource().getSource();
    markers.clear(true);
    markers.addFeatures(Object.values(featuresRef.current)
      .filter((feature) => feature.get('visible'))
      .map((feature) => new Feature({
        geometry: new Point(feature.getGeometry().getCoordinateAt(0.5)),
        marker: feature.marker,
      })));
  }, [map, areas, editor.id, filter]);

  // remove the pins when the editor closes
  useEffect(() => {
    if (map?.get('avalanchePins') && !editor.mode) { helpersRef.current.clearPins(); }
  }, [map, editor.mode]);

  // the accepted route; there is none once the editor closes
  useEffect(() => {
    if (map) { routeFeature(map).getGeometry().setCoordinates(editor.route.map((pair) => ll2g(pair))); }
  }, [map, editor.route]);

  // a pin grows while its card has the pointer
  useEffect(() => {
    if (!map?.get('avalanchePins')) { return; }

    Object.entries(pinsRef.current).forEach(([key, pin]) => {
      const linked = key === editor.linked;
      if (!!pin.get('linked') !== linked) { pin.set('linked', linked); }
    });
  }, [map, editor.linked, editor.order]);

  // midpoints removed in the side panel, and midpoint numbers in route order
  useEffect(() => {
    if (!map?.get('avalanchePins')) { return; }
    const { getPin, removePin } = helpersRef.current;

    Object.keys(pinsRef.current).filter(isMidpoint).forEach((key) => {
      if (!editor.points[key]) { removePin(key); }
    });

    editor.order.filter(isMidpoint).forEach((key, ii) => {
      const pin = getPin(key);
      if (!pin || pin.get('number') === ii + 1) { return; }

      const styles = pinStyles(key, ii + 1);
      pin.normal = styles.static;
      pin.hover = styles.hover;
      pin.active = styles.active;
      pin.set('number', ii + 1);
    });
  }, [map, editor.points, editor.order]);

  // every pin's card while the area is edited, and a new end's spinner card
  // while it is checked; the one hovered or linked to its side panel card on top
  const tips = Object.entries(pins).map(([key, pin]) => {
    const raised = key === hovered || key === editor.linked;
    if (key === 'end' && endPending) {
      return <PinTip key={key} map={map} pin={pin} raised={raised} loading />;
    }
    if (!editor.points[key]) { return null; }

    const { name, description, location } = editor.points[key];
    const number = editor.order.filter(isMidpoint).indexOf(key) + 1;
    // what is written of the point, or else what is near it
    const nearby = description.trim() ? [] : getReferences(location).map((reference) => reference.phrase);
    const loading = !!editor.lookups[key] || (location.pending instanceof Set && location.pending.size > 0);

    return (
      <PinTip
        key={key}
        map={map}
        pin={pin}
        raised={raised}
        dragged={key === dragged}
        marker={<PointMarker pointKey={key} number={number} />}
        title={name.trim() || pointTitle(key, number)}
        subtitle={getRoadName(location)}
        description={description.trim()}
        lines={[...new Set(nearby)]}
        loading={loading} />
    );
  });

  return <>
    {tips}

    <ConfirmDialog
      open={!!deleting}
      title='Delete avalanche area?'
      confirmLabel='Delete'
      confirmIcon={faTrashCan}
      danger
      onConfirm={() => deleteArea(deleting)}
      onCancel={() => setDeleting(null)}
    >
      Are you sure you want to delete {deleting?.name}? This can not be undone.
    </ConfirmDialog>
  </>;
}
