// React
import { use, useEffect, useRef, useState } from 'react';
import { useDispatch, useSelector } from 'react-redux';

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
import ConfirmDialog from '../../shared/ConfirmDialog';
import {
  LOCKED_MESSAGE, MIDPOINT_MESSAGE, MIDPOINT_TOLERANCE_METRES, NO_ROAD_MESSAGE, SAME_ROAD_MESSAGE,
  distanceFromRoute, isFindingRoad, isMidpoint, orderPoints, pointKey, pointTooltip,
} from '../../../mapsetup/helpers';
import { deleteAvalancheArea, refreshAvalancheAreas } from '../../../slices/avalancheAreas';
import RideFeature, { PinFeature } from '../feature';
import { g2ll, ll2g, selectFeature } from '../helpers';
import Styles, { avalancheAreaStyles, labelStyle } from '../styles';
import { applyPinLocationUpdate, updateRoute } from './Pins';

/* DBC22-7831: avalanche areas on the Map Setup page, and, for superusers, the
 * pins and route for creating or editing one.
 *
 * Start and end pins and the route follow PinsLayer: they live on `map.pins`
 * as `map.start`, `map.end` and `map.route`, so applyPinLocationUpdate,
 * updateRoute and getSnapped work unchanged.  Midpoint pins have their own
 * layer above it, because getSnapped clears other features from `map.pins`
 * and midpoints sit on the route.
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

function addMidpointsLayer(map) {
  if (!map.get('avalancheMidpoints')) {
    const layer = new VectorLayer({
      classname: 'avalanche-midpoints',
      visible: true,
      source: new VectorSource({ format: new GeoJSON() }),
      style: layerStyle,
    });
    layer.listenForHover = true;
    layer.listenForClicks = true;
    layer.canDragFeatures = true;
    layer.setZIndex(1001);  // above the route on the pins layer
    map.addLayer(layer);
    map.set('avalancheMidpoints', layer);
  }
  return map.get('avalancheMidpoints');
}

/* Pins layer and route, as set up in PinsLayer */
function addPinsLayer(map, debugOptions) {
  if (map.get('pins')) { return; }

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
  map.addLayer(layer);
  map.pins = layer;
  map.set('pins', layer);

  map.route = new PinFeature({ style: 'route', geometry: new LineString([]), isVisible: true, noSelect: true });
  layer.getSource().addFeature(map.route);

  map.route2 = new PinFeature({ style: 'route2', geometry: new LineString([]), isVisible: debugOptions.alternateRoutes, noSelect: true });
  map.get('debug').getSource().addFeature(map.route2);

  map.route3 = new PinFeature({ style: 'route3', geometry: new LineString([]), isVisible: debugOptions.alternateRoutes, noSelect: true });
  map.get('debug').getSource().addFeature(map.route3);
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
  const debugOptions = useSelector(state => state.debugging);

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
  const midPinsRef = useRef({});  // midpoint pins by editor key
  const routeRef = useRef(null);  // last route between start and end, lng/lat
  const placementsRef = useRef({});  // latest placement of each pin, by editor key

  /* Helpers */
  const getPin = (key) => {
    if (key === 'start') { return map.start; }
    if (key === 'end') { return map.end; }
    return midPinsRef.current[key];
  };

  const addPin = (key, coordinate, location) => {
    const pin = new PinFeature({
      style: isMidpoint(key) ? 'mid' : key,
      geometry: new Point(coordinate),
      action: `set ${key}`,
      isVisible: true,
      cursor: 'grab',
      canDrag: true,
      ignorePreview: true,
      type: 'avalanche pin',
      key,
    });
    pin.dragEnd = (coords, e) => dragEndHandler(e, pin);

    if (location) { pin.set('dra', location); }

    if (isMidpoint(key)) {
      midPinsRef.current[key] = pin;
      map.get('avalancheMidpoints').getSource().addFeature(pin);
    } else {
      map[key] = pin;
      map.pins.getSource().addFeature(pin);
    }
    return pin;
  };

  const removePin = (key) => {
    delete placementsRef.current[key];
    const pin = getPin(key);
    if (!pin) { return; }

    if (isMidpoint(key)) {
      map.get('avalancheMidpoints').getSource().removeFeature(pin);
      delete midPinsRef.current[key];
    } else {
      map.pins.getSource().removeFeature(pin);
      map[key] = null;
    }
  };

  const clearPins = () => {
    removePin('start');
    removePin('end');
    Object.keys(midPinsRef.current).forEach(removePin);
    map.route.set('tlids', []);
    map.route.getGeometry().setCoordinates([]);
    routeRef.current = null;
  };

  // current pin helpers, for the effects below
  const pinsRef = useRef();
  pinsRef.current = { getPin, removePin, clearPins };

  /* Snap the pin to a road and look up its location, as for event pins.
   * Returns the resolved location once the road is known.  Reference
   * locations still arriving for an earlier placement of the pin, or for a
   * pin since removed, are ignored.
   */
  const placePin = async (e, pin) => {
    const key = pin.get('key');
    const placement = Symbol(key);
    placementsRef.current[key] = placement;

    let resolved;
    const capture = (action) => {
      if (placementsRef.current[key] !== placement) { return; }

      if (action.type === pin.action && !action.value.pending) {
        resolved = action.value;
      }
      dispatchRef.current(action);
    };
    await applyPinLocationUpdate(e, pin, capture);
    return resolved;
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
      point.key !== key && point.location?.name && !isFindingRoad(point.location)
    ));
    if (others.some((point) => point.location.name !== location.name)) {
      setAlertContext({ message: SAME_ROAD_MESSAGE });
      return false;
    }

    if (isMidpoint(key)) {
      if (!routeRef.current || distanceFromRoute(location.coords, routeRef.current) > MIDPOINT_TOLERANCE_METRES) {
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
    if (!routeRef.current) { return; }

    const current = editorRef.current;
    const order = current.order.includes(key)
      ? current.order
      : [...current.order.slice(0, -1), key, ...current.order.slice(-1)];
    const editor = {
      ...current,
      order,
      points: { ...current.points, [key]: { ...current.points[key], key, location } },
    };
    dispatchRef.current({ type: 'update order', value: orderPoints(editor, routeRef.current) });
  };

  /* Dragging a pin to a new location, reverting it if the new location
   * isn't valid
   */
  const dragEndHandler = async (e, pin) => {
    const key = pin.get('key');
    const previous = editorRef.current.points[key]?.location;
    pin.unset('dragStartCoordinate', true);
    if (!previous) { return; }

    const location = await placePin(e, pin);
    if (getPin(key) !== pin) { return; }

    if (isValidPlacement(key, location)) {
      if (isMidpoint(key)) { reorder(key, location); }
      return;
    }

    delete placementsRef.current[key];
    pin.getGeometry().setCoordinates(ll2g(previous.coords));
    pin.set('dra', previous);
    dispatchRef.current({ type: 'restore point', key, value: previous });
    updateRoute(e.map);
  };

  // select an area, or nothing, without the page's tooltip
  const selectArea = (feature) => {
    onSelectRef.current?.(null);
    selectFeature(map, feature);
  };

  /* Context menu actions */
  const newStart = (coordinate, pixel) => {
    selectArea(null);
    dispatchRef.current({ type: 'new' });
    const pin = addPin('start', coordinate);
    map.getView().animate({ center: coordinate, duration: 250, easing: linear });
    placePin({ coordinate, pixel, map }, pin);
    setAlertContext({ message: 'Right click again to add an avalanche area end point' });
  };

  const newEnd = async (coordinate, pixel) => {
    dispatchRef.current({ type: 'add point', key: 'end' });
    const pin = addPin('end', coordinate);
    const location = await placePin({ coordinate, pixel, map }, pin);
    if (getPin('end') !== pin) { return; }  // editor closed during the lookup

    if (!isValidPlacement('end', location)) {
      removePin('end');
      dispatchRef.current({ type: 'remove point', key: 'end' });
      updateRoute(map);
      return;
    }

    dispatchRef.current({ type: 'update mode', value: 'open' });
    setAlertContext({ message: 'Right click again between start and end to set midpoints' });
  };

  const addMidpoint = async (coordinate, pixel) => {
    const key = `mid${editorRef.current.nextMid}`;
    dispatchRef.current({ type: 'add point', key });
    const pin = addPin(key, coordinate);
    const location = await placePin({ coordinate, pixel, map }, pin);
    if (getPin(key) !== pin) { return; }

    if (!isValidPlacement(key, location)) {
      removePin(key);
      dispatchRef.current({ type: 'remove point', key });
      return;
    }
    reorder(key, location);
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
      addPin(pointKey(ii, area.points.length), ll2g(point.location.coords), point.location);
    });

    const coords = area.geometry.coordinates.map((pair) => ll2g(pair));
    map.route.getGeometry().setCoordinates(coords);
    routeRef.current = area.geometry.coordinates;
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
    const onRoute = found.includes(e.map.route);

    const items = [];
    if (!editor.mode) {
      if (area) {
        selectArea(area);
        items.push(
          { label: 'Edit avalanche area', action: () => editArea(area.get('avalancheArea')) },
          { label: 'Delete avalanche area', action: () => confirmDelete(area.get('avalancheArea')) },
        );
      } else {
        items.push({ label: 'New avalanche area start', action: () => newStart(coordinate, pixel) });
      }

    } else if (editor.mode === 'start') {
      if (!pin) {
        items.push({ label: 'New avalanche area end', action: () => newEnd(coordinate, pixel) });
      }
      items.push({ label: 'Cancel new avalanche area', action: cancelNew });

    } else if (pin && isMidpoint(pin.get('key'))) {
      items.push({ label: 'Remove midpoint', action: () => removeMidpoint(pin.get('key')) });

    } else if (onRoute && !pin) {
      items.push({ label: 'Add midpoint here', action: () => addMidpoint(coordinate, pixel) });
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

  // set up layers and handlers once per map
  useEffect(() => {
    if (!map) { return; }

    addAvalancheAreasLayer(map);
    addPinsLayer(map, debugOptions);
    addMidpointsLayer(map);

    // remember the last route found, as dragging clears it while it updates
    const onRouteChange = () => {
      const coords = map.route.getGeometry().getCoordinates();
      if (coords.length > 1) {
        routeRef.current = coords.map((pair) => g2ll(pair));
      }
    };
    map.route.getGeometry().on('change', onRouteChange);

    return () => {
      map.route.getGeometry().un('change', onRouteChange);
    };
  }, [map, debugOptions]);

  useEffect(() => {
    map?.route2?.set('visible', debugOptions.alternateRoutes);
    map?.route3?.set('visible', debugOptions.alternateRoutes);
  }, [map, debugOptions]);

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
    if (map?.pins && (!editor.mode || closing)) {
      pinsRef.current.clearPins();
    }
  }, [map, editor.mode, closing]);

  // pin tooltips, and midpoints removed in the side panel
  useEffect(() => {
    if (!map?.pins) { return; }
    const { getPin, removePin } = pinsRef.current;

    Object.keys(midPinsRef.current).forEach((key) => {
      if (!editor.points[key]) { removePin(key); }
    });

    Object.entries(editor.points).forEach(([key, point]) => {
      const pin = getPin(key);
      if (!pin) { return; }

      pin.hover = [Styles.pin[pin.get('style')].hover, labelStyle(pointTooltip(key, point), 14, -6)];
      pin.changed();
    });
  }, [map, editor.points]);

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
