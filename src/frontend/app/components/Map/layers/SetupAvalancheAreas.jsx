// React
import { use, useEffect, useRef, useState } from 'react';
import { useDispatch } from 'react-redux';

// External imports
import { faTrash } from '@fortawesome/pro-regular-svg-icons';

// OpenLayers
import { LineString, Point } from 'ol/geom';
import { linear } from 'ol/easing';
import GeoJSON from 'ol/format/GeoJSON';
import VectorLayer from 'ol/layer/Vector';
import VectorSource from 'ol/source/Vector';

// Internal imports
import { AlertContext, MapContext } from '../../../contexts';
import { API_HOST } from '../../../env';
import { getNearby } from '../../../events/forms/Location/helpers';
import { getRoute } from '../../../shared';
import { get } from '../../../shared/helpers';
import ConfirmDialog from '../../shared/ConfirmDialog';
import {
  LOCKED_MESSAGE, LOOKUP_FAILED_MESSAGE, MIDPOINT_MESSAGE, MIDPOINT_TOLERANCE_METRES, NO_ROAD_MESSAGE,
  SAME_ROAD_MESSAGE, distanceFromRoute, isMidpoint, orderPoints, pointKey, pointTooltip,
} from '../../../mapsetup/helpers';
import { deleteAvalancheArea, refreshAvalancheAreas } from '../../../slices/avalancheAreas';
import RideFeature, { PinFeature } from '../feature';
import { g2ll, getDRA, ll2g, selectFeature, snapToRoad } from '../helpers';
import Styles, { avalancheAreaStyles, labelStyle } from '../styles';
import { pinLocation } from './Pins';

/* DBC22-7831: avalanche areas on the Map Setup page, and, for superusers, the
 * pins and route for creating or editing one.
 *
 * Pins and the route have their own layers.  The editor holds each point's
 * accepted location and the accepted route; a pin's new spot is looked up,
 * checked, and only then written to the editor.  Each lookup has a token, so
 * results for an earlier spot, or from before the editor closed, are dropped.
 */

function layerStyle(feature) {
  if (!feature.get('visible')) { return null; }
  if (feature.get('selected')) { return feature.active; }
  return feature.get('hovered') ? feature.hover : feature.normal;
}

function addAvalancheAreasLayer(map) {
  if (!map.get('avalancheAreas')) {
    const layer = new VectorLayer({
      classname: 'avalanche-areas',
      visible: true,
      source: new VectorSource({ format: new GeoJSON() }),
      style: layerStyle,
      renderBuffer: 30,
    });
    layer.listenForHover = true;
    layer.listenForClicks = true;
    map.addLayer(layer);
    map.set('avalancheAreas', layer);
  }
  return map.get('avalancheAreas');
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
    layer.setZIndex(1000);
    layer.getSource().addFeature(new PinFeature({
      style: 'route', geometry: new LineString([]), isVisible: true, noSelect: true,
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
    layer.setZIndex(1001);  // above the route
    map.addLayer(layer);
    map.set('avalanchePins', layer);
  }
  return map.get('avalanchePins');
}

/* `filter` and `visible` as in the other Map Setup layers.  `canEdit` turns on
 * the right-click menu, which the page asks for through the layer's
 * `contextMenu(e)`, and `onSelect(null)` hides the page's callout when the
 * menu or the editor takes over the selection.  `closing` takes the pins off
 * the map while the side panel closes.
 */
export default function SetupAvalancheAreasLayer({
  areas, editor, dispatch, filter, visible = true, canEdit = false, closing = false, onSelect,
}) {
  const { setAlertContext } = use(AlertContext);
  const { map } = use(MapContext);
  const storeDispatch = useDispatch();

  const [ deleting, setDeleting ] = useState(null);
  // kept after closing, so the dialog text holds
  const deletedRef = useRef();
  if (deleting) { deletedRef.current = deleting; }

  // current values for map event handlers registered once
  const editorRef = useRef(editor);
  const dispatchRef = useRef(dispatch);
  const activeRef = useRef(visible && canEdit);
  const onSelectRef = useRef(onSelect);
  editorRef.current = editor;
  dispatchRef.current = dispatch;
  activeRef.current = visible && canEdit;
  onSelectRef.current = onSelect;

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

  /* Helpers */
  const getPin = (key) => pinsRef.current[key];

  const setDraggable = (pin, canDrag) => {
    pin.set('canDrag', canDrag);
    pin.set('cursor', canDrag ? 'grab' : 'pointer');
  };

  // a new pin stays put until its spot is accepted
  const addPin = (key, coordinate, canDrag = false) => {
    const pin = new PinFeature({
      style: isMidpoint(key) ? 'mid' : key,
      geometry: new Point(coordinate),
      isVisible: true,
      cursor: canDrag ? 'grab' : 'pointer',
      canDrag,
      ignorePreview: true,
      type: 'avalanche pin',
      key,
    });
    pin.dragEnd = (coords, e) => dragEndHandler(e, pin);

    pinsRef.current[key] = pin;
    map.get('avalanchePins').getSource().addFeature(pin);
    return pin;
  };

  const removePin = (key) => {
    const pin = getPin(key);
    if (!pin) { return; }

    map.get('avalanchePins').getSource().removeFeature(pin);
    delete pinsRef.current[key];
  };

  // also drops every lookup still running
  const clearPins = () => {
    lookupsRef.current = {};
    nearbyRef.current = {};
    routeRef.current += 1;
    endCheckRef.current = null;
    startRef.current = null;

    Object.keys(pinsRef.current).forEach(removePin);
    routeFeature(map).getGeometry().setCoordinates([]);
  };

  // current pin helpers, for the effects below
  const helpersRef = useRef();
  helpersRef.current = { getPin, removePin, clearPins };

  const isCurrent = (key, token) => lookupsRef.current[key] === token;

  /* Snap a pin's spot to a road and look up its road, as for event pins.
   * Returns the location and the snapped coordinate, or null once a later
   * lookup for the same key, or closing the editor, has replaced this one.
   */
  const locate = async (key, coordinate) => {
    const token = ++tokenRef.current;
    lookupsRef.current[key] = token;
    dispatchRef.current({ type: 'update lookup', key, value: true });

    try {
      const snapped = snapToRoad(coordinate, map.getPixelFromCoordinate(coordinate), map) || coordinate;
      const [ lng, lat ] = g2ll(snapped);
      const [ timezone, { properties, closest } ] = await Promise.all([
        get(`${API_HOST}/api/timezone`, { lat, lng }),
        getDRA(snapped, null, map),
      ]);
      if (!isCurrent(key, token)) { return null; }

      const coords = closest ? closest.geometry.coordinates : [lng, lat];
      const location = pinLocation({
        name: 'pending',
        pending: true,
        nearbyPending: false,
        nearbyError: '',
        coords,
        candidates: [],
      }, properties, timezone);
      return { location, coordinate: ll2g(coords), token };

    } catch (error) {
      if (!isCurrent(key, token)) { return null; }
      throw error;

    } finally {
      if (isCurrent(key, token)) {
        dispatchRef.current({ type: 'update lookup', key, value: false });
      }
    }
  };

  /* The route between two lng/lat points: empty when none is found, and
   * undefined once a later request has replaced this one
   */
  const route = async (from, to) => {
    const token = ++routeRef.current;
    dispatchRef.current({ type: 'update lookup', key: 'route', value: true });

    try {
      const result = await getRoute(from, to);
      if (token !== routeRef.current) { return undefined; }
      return result?.route?.length > 1 ? result.route : [];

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

    getNearby(`set ${key}`, location, (action) => {
      if (nearbyRef.current[key] === token) { dispatchRef.current(action); }
    });
  };

  // the pin's new spot, once it has passed the checks; the start stays put
  // while an end is checked
  const accept = (key, pin, { location, coordinate }) => {
    pin.getGeometry().setCoordinates(coordinate);
    setDraggable(pin, !(key === 'start' && endCheckRef.current));
    dispatchRef.current({ type: 'update location', key, value: location });
    findNearby(key, location);
  };

  const lookupFailed = (error) => {
    console.error(error);
    setAlertContext({ message: LOOKUP_FAILED_MESSAGE });
  };

  /* Check a placed pin: on a road, on the same road as the other points, and
   * for midpoints, on the route between start and end.  Shows a toast and
   * returns false when it isn't.
   */
  const isValidPlacement = (key, location) => {
    if (!location?.name || location.name === 'error') {
      setAlertContext({ message: NO_ROAD_MESSAGE });
      return false;
    }

    const others = Object.values(editorRef.current.points).filter((point) => (
      point.key !== key && point.location?.name
    ));
    if (others.some((point) => point.location.name !== location.name)) {
      setAlertContext({ message: SAME_ROAD_MESSAGE });
      return false;
    }

    if (isMidpoint(key)) {
      const line = editorRef.current.route;
      if (line.length < 2 || distanceFromRoute(location.coords, line) > MIDPOINT_TOLERANCE_METRES) {
        setAlertContext({ message: MIDPOINT_MESSAGE });
        return false;
      }
    }

    return true;
  };

  /* Order the points along the route after a midpoint is placed.  The
   * midpoint's resolved location is passed in, as editor state may not have
   * caught up yet.
   */
  const reorder = (key, location) => {
    const current = editorRef.current;
    if (current.route.length < 2) { return; }

    const order = current.order.includes(key)
      ? current.order
      : [...current.order.slice(0, -1), key, ...current.order.slice(-1)];
    const editor = {
      ...current,
      order,
      points: { ...current.points, [key]: { ...current.points[key], key, location } },
    };
    dispatchRef.current({ type: 'update order', value: orderPoints(editor, current.route) });
  };

  /* Dragging a pin to a new spot.  Start and end are routed again, with the
   * other end held still meanwhile.  The pin goes back if the spot isn't
   * valid or can't be checked.
   */
  const dragEndHandler = async (e, pin) => {
    const key = pin.get('key');
    pin.unset('dragStartCoordinate', true);
    const previous = editorRef.current.points[key]?.location;
    if (!previous?.coords) { return; }

    const revert = () => pin.getGeometry().setCoordinates(ll2g(previous.coords));
    const otherKey = key === 'start' ? 'end' : 'start';
    const other = !isMidpoint(key) && editorRef.current.points[otherKey]?.location?.coords && getPin(otherKey);
    if (other) { setDraggable(other, false); }

    // locate sets the key's token before its first await
    const lookup = locate(key, pin.getGeometry().getCoordinates());
    const token = lookupsRef.current[key];

    try {
      const found = await lookup;
      if (!found || getPin(key) !== pin) { return; }

      if (!isValidPlacement(key, found.location)) {
        revert();
        return;
      }

      if (other) {
        const otherCoords = editorRef.current.points[otherKey].location.coords;
        const line = key === 'start'
          ? await route(found.location.coords, otherCoords)
          : await route(otherCoords, found.location.coords);
        if (!line || !isCurrent(key, token) || getPin(key) !== pin) { return; }

        if (!line.length) {
          lookupFailed(new Error('No route between the start and end points'));
          revert();
          return;
        }
        dispatchRef.current({ type: 'update route', value: line });
      }

      accept(key, pin, found);
      if (isMidpoint(key)) { reorder(key, found.location); }

    } catch (error) {
      if (!isCurrent(key, token) || getPin(key) !== pin) { return; }
      lookupFailed(error);
      revert();

    } finally {
      // a later drag of this pin releases the other end itself
      if (other && isCurrent(key, token)) { setDraggable(other, true); }
    }
  };

  // select an area, or nothing, without the page's tooltip
  const selectArea = (feature) => {
    onSelectRef.current?.(null);
    selectFeature(map, feature);
  };

  /* Context menu actions */
  const newStart = async (coordinate) => {
    selectArea(null);
    dispatchRef.current({ type: 'new' });
    const pin = addPin('start', coordinate);
    map.getView().animate({ center: coordinate, duration: 250, easing: linear });
    setAlertContext({ message: 'Right click again to add an avalanche area end point' });

    const lookup = locate('start', coordinate);
    const placed = lookup.then((found) => found?.location || null, () => null);
    startRef.current = placed;

    try {
      const found = await lookup;
      if (!found || getPin('start') !== pin) { return; }
      accept('start', pin, found);

    } catch (error) {
      if (getPin('start') !== pin) { return; }
      lookupFailed(error);
      dispatchRef.current({ type: 'close' });

    } finally {
      if (startRef.current === placed) { startRef.current = null; }
    }
  };

  /* The end has no pin or point until it is on the start's road and routed.
   * Meanwhile no other end can be chosen and the start stays put.
   */
  const newEnd = async (coordinate) => {
    const startPin = getPin('start');
    if (!startPin) { return; }

    const check = Symbol('end');
    endCheckRef.current = check;
    setDraggable(startPin, false);

    try {
      // wait for a new start's road
      const start = startRef.current
        ? (await startRef.current)?.coords
        : editorRef.current.points.start?.location?.coords;
      if (!start || endCheckRef.current !== check) { return; }

      const found = await locate('end', coordinate);
      if (!found) { return; }
      if (!isValidPlacement('end', found.location)) { return; }

      const line = await route(start, found.location.coords);
      if (!line || !isCurrent('end', found.token)) { return; }
      if (!line.length) {
        lookupFailed(new Error('No route between the start and end points'));
        return;
      }

      dispatchRef.current({ type: 'add point', key: 'end', location: found.location });
      dispatchRef.current({ type: 'update route', value: line });
      dispatchRef.current({ type: 'update mode', value: 'open' });
      addPin('end', found.coordinate, true);
      findNearby('end', found.location);
      setAlertContext({ message: 'Right click again between start and end to set midpoints' });

    } catch (error) {
      if (endCheckRef.current !== check) { return; }
      lookupFailed(error);

    } finally {
      if (endCheckRef.current === check) {
        endCheckRef.current = null;
        setDraggable(startPin, true);
      }
    }
  };

  const addMidpoint = async (coordinate) => {
    const key = `mid${editorRef.current.nextMid}`;
    dispatchRef.current({ type: 'add point', key });
    const pin = addPin(key, coordinate);

    const discard = () => {
      removePin(key);
      dispatchRef.current({ type: 'remove point', key });
    };

    try {
      const found = await locate(key, coordinate);
      if (!found || getPin(key) !== pin) { return; }

      if (!isValidPlacement(key, found.location)) {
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

  const removeMidpoint = (key) => {
    dispatchRef.current({ type: 'remove point', key });
  };

  const cancelNew = () => {
    dispatchRef.current({ type: 'close' });
  };

  const editArea = (area) => {
    if (area.has_active_events) {
      setAlertContext({ message: LOCKED_MESSAGE });
      return;
    }

    selectArea(null);
    dispatchRef.current({ type: 'edit', value: area });
    area.points.forEach((point, ii) => {
      addPin(pointKey(ii, area.points.length), ll2g(point.location.coords), true);
    });

    const coords = area.geometry.coordinates.map((pair) => ll2g(pair));
    map.getView().fit(new LineString(coords).getExtent(), { duration: 300, padding: [100, 100, 100, 100] });
  };

  const confirmDelete = (area) => {
    if (area.has_active_events) {
      setAlertContext({ message: LOCKED_MESSAGE });
      return;
    }

    setDeleting(area);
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
        storeDispatch(refreshAvalancheAreas());
      } else {
        console.error(error);
        setAlertContext({ message: 'Avalanche area delete unsuccessful.' });
      }
    });
  };

  // the menu rows for a right-click on the map, by editor mode; none for no menu
  const contextHandler = (e) => {
    if (!activeRef.current) { return []; }

    const editor = editorRef.current;
    const coordinate = e.coordinate;
    const pixel = e.pixel;

    const found = e.map.getFeaturesAtPixel(pixel, {
      layerFilter: (layer) => layer.listenForClicks,
    });
    const pin = found.find((feature) => feature.get('type') === 'avalanche pin');
    const area = found.find((feature) => feature.get('type') === 'avalanche area');
    const onRoute = found.includes(routeFeature(e.map));

    // the start is placed or still being looked up, and no end is being checked
    const canEnd = !endCheckRef.current && !editor.lookups.route && (
      !!startRef.current || (!!editor.points.start?.location?.coords && !editor.lookups.start)
    );
    // midpoints are checked against the route, so not while it may change
    // one new midpoint at a time: one still being placed has no spot to order by
    const canMid = !editor.lookups.start && !editor.lookups.end && !editor.lookups.route &&
      !editor.order.some((key) => isMidpoint(key) && !editor.points[key]?.location?.coords);

    const items = [];
    if (!editor.mode) {
      if (area) {
        selectArea(area);
        items.push(
          { label: 'Edit avalanche area', action: () => editArea(area.get('avalancheArea')) },
          { label: 'Delete avalanche area', action: () => confirmDelete(area.get('avalancheArea')) },
        );
      } else {
        items.push({ label: 'New avalanche area start', action: () => newStart(coordinate) });
      }

    } else if (editor.mode === 'start') {
      if (!pin && canEnd) {
        items.push({ label: 'New avalanche area end', action: () => newEnd(coordinate) });
      }
      items.push({ label: 'Cancel new avalanche area', action: cancelNew });

    } else if (pin && isMidpoint(pin.get('key'))) {
      items.push({ label: 'Remove midpoint', action: () => removeMidpoint(pin.get('key')) });

    } else if (onRoute && !pin && canMid) {
      items.push({ label: 'Add midpoint here', action: () => addMidpoint(coordinate) });
    }

    const target = pin || area;
    if (target) {
      items.push({
        label: 'Dump feature to console',
        debugging: true,
        action: () => console.log(target.getProperties()),
      });
    }
    items.push({
      label: 'Dump editor to console',
      debugging: true,
      action: () => console.log(editorRef.current),
    });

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
    addRouteLayer(map);
    addPinsLayer(map);
  }, [map]);

  useEffect(() => { map?.get('avalancheAreas')?.setVisible(visible); }, [map, visible]);

  // draw areas, hiding those filtered out and the one being edited until its
  // panel starts to close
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
        featuresRef.current[area.id] = feature;
        source.addFeature(feature);
      } else {
        feature.getGeometry().setCoordinates(coords);
      }

      feature.set('avalancheArea', area);
      feature.set('visible', (!filter || filter(area)) && (closing || area.id !== editor.id));
    });

    Object.entries(featuresRef.current).forEach(([id, feature]) => {
      if (ids.has(id)) { return; }

      if (map.selectedFeature === feature) { selectFeature(map, null); }
      source.removeFeature(feature);
      delete featuresRef.current[id];
    });
  }, [map, areas, editor.id, filter, closing]);

  // remove the pins when the editor closes, or as soon as its panel starts to
  useEffect(() => {
    if (map?.get('avalanchePins') && (!editor.mode || closing)) {
      helpersRef.current.clearPins();
    }
  }, [map, editor.mode, closing]);

  // the accepted route, until the panel starts to close
  useEffect(() => {
    if (!map) { return; }
    const coords = editor.mode && !closing ? editor.route.map((pair) => ll2g(pair)) : [];
    routeFeature(map).getGeometry().setCoordinates(coords);
  }, [map, editor.mode, editor.route, closing]);

  // pin tooltips, and midpoints removed in the side panel
  useEffect(() => {
    if (!map?.get('avalanchePins')) { return; }
    const { getPin, removePin } = helpersRef.current;

    Object.keys(pinsRef.current).filter(isMidpoint).forEach((key) => {
      if (!editor.points[key]) { removePin(key); }
    });

    Object.entries(editor.points).forEach(([key, point]) => {
      const pin = getPin(key);
      if (!pin) { return; }

      const tooltip = pointTooltip(key, point, !!editor.lookups[key]);
      pin.hover = [Styles.pin[pin.get('style')].hover, labelStyle(tooltip, 14, -6)];
      pin.changed();
    });
  }, [map, editor.points, editor.lookups]);

  return (
    <ConfirmDialog
      open={!!deleting}
      title={`Delete ${deletedRef.current?.name || ''}`}
      confirmLabel='Delete'
      confirmIcon={faTrash}
      danger
      onConfirm={() => deleteArea(deleting)}
      onCancel={() => setDeleting(null)}
    >
      Are you sure you want to delete this avalanche area? This can not be undone.
    </ConfirmDialog>
  );
}
