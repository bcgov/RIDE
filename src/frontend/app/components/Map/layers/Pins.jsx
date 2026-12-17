import { useContext, useEffect, useRef, useState } from 'react';
import { useSelector } from 'react-redux';

import { Point, LineString } from 'ol/geom';
import { linear } from 'ol/easing';
import * as ol from 'ol';
import GeoJSON from 'ol/format/GeoJSON';
import VectorLayer from 'ol/layer/Vector';
import VectorSource from 'ol/source/Vector';

import { AlertContext, AuthContext, MapContext } from '../../../contexts';
import { API_HOST } from '../../../env';
import { getRoute, getRouteWithoutClosures, getRouteWithoutClosuresOrFSRs } from '../../../shared';
import { get } from '../../../shared/helpers';
import { getNearby } from '../../../events/forms/Location/helpers';
import { Drag, g2ll, getDRA, getSnapped, ll2g, selectFeature } from '../helpers';
import { PinFeature } from '../feature';
import { transform_road_abbreviations } from "../../shared/helper";
import ContextMenu from '../../../events/ContextMenu';

globalThis.ol = ol;

function layerStyle(feature) {
  if (!feature.get('visible')) { return null; }
  if (feature.get('selected')) { return feature.active; }
  return feature.get('hovered') ? feature.hover : feature.normal;
}


export function clearPins(map) {
  map.pins.getSource().removeFeature(map.start);
  map.pins.getSource().removeFeature(map.end);
  map.pins.getSource().remove('start nearby intersections');
  map.pins.getSource().remove('end nearby intersections');
  map.route.getGeometry().setCoordinates([]);
  map.start = map.end = null;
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


/* The location of a pin once its road is known: the pending location with the
 * road's properties, its display name and aliases, and road abbreviations
 * expanded.  `properties` is empty when no road was found.
 */
export function pinLocation(location, properties, timezone) {
  let aliases = [
    properties?.ROAD_NAME_FULL,
    properties?.ROAD_NAME_ALIAS1,
    properties?.ROAD_NAME_ALIAS2,
    properties?.ROAD_NAME_ALIAS3,
    properties?.ROAD_NAME_ALIAS4,
  ].filter(Boolean);

  // Prioritize Highway name with number
  const routeNumber = properties?.HIGHWAY_ROUTE_NUMBER?.split('+')[0];
  let name = (routeNumber && properties?.ROAD_CLASS !== 'ramp') ? `Highway ${routeNumber}` : properties?.ROAD_NAME_FULL;
  if (!name) { name = 'error'; }

  aliases = aliases.filter((alias) => alias !== name);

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
  * `snapped` optional: pass when caller already computed it (e.g. guarded drag).
  */
export async function applyPinLocationUpdate(e, point, dispatch, snapped, search) {
  point.set('dra', null);
  const snappedCoord = snapped ?? getSnapped(e.coordinate, e.pixel, e.map);
  const [ lng, lat ] = g2ll(snappedCoord);
  const timezone = await get(`${API_HOST}/api/timezone`, { lat, lng });

  let location = {
    name: 'pending',
    pending: true,
    nearbyPending: false,
    nearbyError: '',
    coords: g2ll(snappedCoord),
    candidates: [],
    ...timezone,
  };

  dispatch({ type: point.action, value: location, });

  point.getGeometry().setCoordinates(snappedCoord);
  const { properties, closest } = await getDRA(snappedCoord, point, e.map);
  point.set('dra', properties);

  updateRoute(e.map);

  location = pinLocation(location, properties, timezone);

  dispatch({ type: point.action, value: location, });

  if (closest) {
    const coords = ll2g(closest.geometry.coordinates);
    point.getGeometry().setCoordinates(coords);
  }

  if (properties) {
    getNearby(point.action, location, dispatch);
    if (search) {
      getNearby(point.action, location, dispatch, search);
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


/* Given an always present (possibly empty) route feature on the map: if
 * there's a start and end point, ask for a route, and if a route is received,
 * update the feature's geometry.  Otherwise, blank the geometry to hide the
 * route
 */
export const updateRoute = async (map) => {
  let route = [], tlids = [], route2 = [], route3 = [];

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

    // DBC22-7472: an avalanche area's event is placed by its points, so it gets no
    // pins to drag, and any left from an earlier event go
    if (evt.location.avalanche) {
      const source = map.pins.getSource();
      if (map.start) { source.removeFeature(map.start); }
      if (map.end) { source.removeFeature(map.end); }
      source.remove('start nearby intersections');
      source.remove('end nearby intersections');
      map.start = map.end = null;
      map.route.getGeometry().setCoordinates([]);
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
      map.start.set('isPreview', !!event.preview);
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

    if (!event.showForm) {
        map.route.getGeometry().setCoordinates([]);
    }

    updateRoute(map);
  }, [event]);

  /* Remove a pin from the map and update the event.  If the pin removed is the
   * start pin and there's an end pin, make the end pin the new start pin.
   */
  const removePin = (feature, map) => {
    const source = map.pins.getSource();
    if (feature === map.start) {
      source.removeFeature(map.start);
      source.remove('start nearby intersections')
      map.start = null;

      if (map.end) {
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
      } else {
        dispatch({ type: 'remove location', key: 'start' });
      }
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

    menuRef.current.style.left = (e.pixel[0] - 2) + 'px';
    menuRef.current.style.top = (e.pixel[1] - 2)+ 'px';
    menuRef.current.style.visibility = undefined;

    if (feature) {
      const map = e.map; // necessary to bind map for callback below

      const coordinate = e.coordinate;
      const pixel = e.pixel;

      if (feature === e.map.route) { return; }
      if (feature === e.map.start || feature === e.map.end) {
        e.stopPropagation();
        setContextMenu([
          {
            label: 'Remove pin',
            action: (e) => {
              e.stopPropagation();
              removePin(feature, map);
              setContextMenu([]);
            }
          },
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
              map.getView().animate({ center: coordinate, duration: 250, easing: linear });
              applyPinLocationUpdate({ coordinate, pixel, map, }, map.end, dispatch);
            }
          });
      }

      if (point) {
          if (point.nearby.filter((nearby) => nearby.id === id).length === 0) {
            items.push({
              label: 'Add to reference locations',
              action: (e) => {
                e.stopPropagation();
                dispatch({ type: 'add nearby', key: feature.get('subkey'), candidate: feature.get('raw')});
                setContextMenu([]);
              },
            });
          } else {
            items.push({
              label: 'Remove from reference locations',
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
    <ContextMenu ref={menuRef} options={contextMenu} setContextMenu={setContextMenu} />
  );
}
