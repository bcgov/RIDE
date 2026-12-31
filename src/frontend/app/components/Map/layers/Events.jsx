import { useContext, useEffect, useState, useRef } from 'react';
import { useSelector, useDispatch, useStore } from 'react-redux';

import * as turf from '@turf/turf';

import {
  faArrowsRotate, faCirclePlus, faClock, faPencil, faRoadCircleCheck, faTrashCan, faWavePulse
} from '@fortawesome/pro-regular-svg-icons';

import { Feature } from 'ol';
import GeoJSON from 'ol/format/GeoJSON.js';
import VectorLayer from 'ol/layer/Vector';
import VectorSource from 'ol/source/Vector';
import { linear } from 'ol/easing';
import { GeometryCollection, LineString, MultiPolygon, Point, Polygon } from 'ol/geom';
import { Icon, Style } from 'ol/style';

import { AlertContext, AuthContext, MapContext } from '../../../contexts.js';

import { g2ll, getDRA, getMotion, ll2g, selectFeature } from '../helpers.js';
import { clickedPointStyle, lineStyle2 } from '../styles.js';
import RoadDataPanel, { nearestLines, truncation } from '../RoadDataPanel.jsx';
import { getArea, getMunicipalityName, getReferences, getRFI, getTimezone } from '../roadData.js';
import RideFeature, { PinFeature } from '../feature.js';
import ContextMenu from '../../../events/ContextMenu.jsx';
import ConfirmDialog from '../../shared/ConfirmDialog.jsx';
import { getInitialEvent } from '../../../events/forms/index.jsx';

import { API_HOST, CLEARING_TIMEOUT, EVENT_POLLING_REFRESH } from '../../../env.js';
import { getIconAndStroke } from '../../../events/icons/index.js';
import { get, getPendingNextUpdate, patch } from '../../../shared/helpers.js';
import { applyPinLocationUpdate, canSetStartAtCoordinate } from './Pins';

import { eventSaved, parseEventTimes, refreshEvents } from '../../../slices/events.js';
import { selectAllServiceAreaBoundaries } from '../../../slices/serviceAreaBoundaries.js';


// Road lines near a map coordinate. GBA is called through the webapp, which
// holds the API key server-side and searches a radius around the point.
async function getITN(coordinate) {
  const [lon, lat] = g2ll(coordinate);
  return get(`${API_HOST}/api/itn`, { lon, lat, count: 1000 }); // the endpoint's maximum
}


// Where an event starts, with its line and the middle of that if it has one
function getPlaces(event) {
  let coords = event.location.start.coords;
  if (Array.isArray(coords[0])) { coords = coords[0]; }

  let start, mid, route;
  event.geometry.geometries.forEach((geo) => {
    if (geo.type === 'Point') {
      start ??= ll2g(geo.coordinates);
    } else if (geo.type === 'LineString') {
      route = turf.lineString(geo.coordinates);
      mid = ll2g(turf.along(route, turf.length(route) / 2).geometry.coordinates);
    }
  });

  return { start: start ?? ll2g(coords), mid, route };
}

function getStyles(event) {
  const styles = {};
  ['static', 'hover', 'active'].forEach((state) => {
    const [icon, stroke, scale] = getIconAndStroke(event, state);
    styles[state] = [new Style({ image: new Icon({ src: icon, scale }), ...stroke, })];
  });
  return styles;
}

// What is drawn along the road: a road condition's area, or the line of any other event
function getStretch(event, route) {
  if (event.type !== 'ROAD_CONDITION') {
    return new LineString(route.geometry.coordinates.map((latLng) => ll2g(latLng)));
  }

  if (Array.isArray(event.polygon[0][0])) {
    const polygons = event.polygon.map((polygon) => polygon.map((latLng) => ll2g(latLng)));
    return new MultiPolygon([polygons]);
  }
  return new Polygon([event.polygon.map((latLng) => ll2g(latLng))]);
}

function addEvent(event, map, dispatch, visibleLayers) {
  event = structuredClone(event);
  const source = map.get('events').getSource();
  const eventOnMap = source.get(event.id);

  const inFuture = new Date(event.timing.startTime) > new Date();
  if (eventOnMap) {
    const version = eventOnMap.get('version');
    const hasStarted = event.version === version && eventOnMap.get('inFuture') && !inFuture;
    if (event.version <= version && !hasStarted) {
      eventOnMap.get('raw').notes = event.notes; // these are saved without a new version
      return; // no other update to make to existing feature
    }

    source.unset(event.id, true);
    source.removeFeature(eventOnMap);
  }

  const { start, mid, route } = getPlaces(event);
  const styles = getStyles(event);

  // capture initial value so that later changes are are handled correctly
  event.was_closure = event.is_closure;
  const feature = new RideFeature({
    styles,
    type: 'event',
    raw: event,
    version: event.version,
    geometry: new GeometryCollection([new Point(mid || start)]),
    inFuture,
  });
  feature.setId(event.id);

  if (feature.getGeometry().getGeometries()[0].getCoordinates()[0] > -1000) {
    feature.getGeometry().getGeometries()[0].transform('EPSG:4326', map.getView().getProjection().getCode());
  }
  feature.set('visible', getVisibility(event, visibleLayers));

  if (route) {
    const gg = feature.getGeometry().getGeometries();
    gg.push(getStretch(event, route));
    feature.getGeometry().setGeometries(gg);
  }
  source.set(event.id, feature, true);
  source.addFeature(feature);

  if (map.selectedFeature && map.selectedFeature.getId() === event.id) {
    selectFeature(map, feature);
  }
  // Only changes what is open, which isn't always the highlighted one
  if (eventOnMap) { dispatch({ type: 'update event', value: event }); }
}

export function getVisibility(event, visibleLayers) {
  const now = new Date()
  const SEVEN_DAYS_AGO = now - 1000 * 60 * 60 * 24 * 7;
  const FIFTEEN_MINUTES_AGO = now - CLEARING_TIMEOUT;

  const normalizedType = (event.type || '').toLowerCase().replaceAll(/\s|_|-/g, '');
  const typeLayerMap = {
    chainup: 'chainups',
    roadcondition: 'roadConditions',
  };
  const typeLayer = typeLayerMap[normalizedType];
  if (typeLayer) {
    // DBC22-6330: Inactive rcs should not show in map
    // DBC22-6446: Inactive chainups also hidden
    if (['chainups', 'roadConditions'].includes(typeLayer) && event.status === 'Inactive') {
      return false;
    }

    return visibleLayers[typeLayer];
  }

  const last_inactivated = new Date(event.last_inactivated);
  if (event.status === 'Active' || last_inactivated > FIFTEEN_MINUTES_AGO) {
    if (event.is_closure) {
      return visibleLayers.closures;

    } else if (event.timing?.startTime && new Date(event.timing.startTime) > now) {
      return visibleLayers.future;

    } else if (event.type === 'Incident' || event.type === 'Planned event') {
      return visibleLayers[event.details.severity.toLowerCase()];
    }

  } else if (event.status === 'Inactive' && event.approved) {
    return visibleLayers.cleared7 && new Date(event.last_inactivated) > SEVEN_DAYS_AGO;
  }

  return true;
}

function layerStyle(feature) {
  if (!feature.get('visible')) { return null; }
  if (feature.get('selected')) { return feature.active; }
  return feature.get('hovered') ? feature.hover : feature.normal;
}

function addEventsLayer(map) {
  if (!map.get('events')) {
    const layer = new VectorLayer({
      classname: 'events',
      visible: true,
      source: new VectorSource({ format: new GeoJSON() }),
      style: layerStyle,
      renderBuffer: 30,
    });
    layer.listenForHover = true;
    layer.listenForClicks = true;
    map.addLayer(layer);
    map.set('events', layer);
  }
}

export default function EventsLayer({ event, dispatch }) {

  const { setAlertContext } = useContext(AlertContext);
  const { authContext } = useContext(AuthContext);
  const { map } = useContext(MapContext);
  const [ contextMenu, setContextMenu ] = useState([]);
  const menuRef = useRef();
  const eventRef = useRef(); // necessary for early-bound handler to read current prop
  eventRef.current = event;
  const [ clearing, setClearing ] = useState(); // kept after closing, so the dialog text holds
  const [ clearOpen, setClearOpen ] = useState(false);
  const [ roadData, setRoadData ] = useState(null);
  const roadDataRequestRef = useRef(); // ignores responses to an earlier lookup

  const status = useSelector(state => state.events.status);
  const storeDispatch = useDispatch()
  const store = useStore();
  const visibleLayers = useSelector(state => state.visibleLayers);
  const serviceAreaBoundaries = useSelector(selectAllServiceAreaBoundaries);
  // DBC22-8073: boundaries load after the session, once the handler is bound
  const boundariesRef = useRef();
  boundariesRef.current = serviceAreaBoundaries;
  const authRef = useRef();
  authRef.current = authContext;

  globalThis.event = event;

  /* "Get data": the DRA segment RIDE picks at a point, with ITN and the
   * Ministry road inventory for comparison, the area the point is in, and the
   * landmarks and crossroads RIDE describes locations from
   */
  const showRoadData = (coordinate, pixel, targetMap) => {
    const coords = g2ll(coordinate);
    // open the panel on the side away from the clicked point
    const side = pixel[0] > targetMap.getSize()[0] / 2 ? 'left' : 'right';
    const request = {};
    roadDataRequestRef.current = request;
    const update = (values) => {
      if (roadDataRequestRef.current === request) { setRoadData((data) => ({ ...data, ...values })); }
    };
    setRoadData({
      coords,
      side,
      area: getArea(coordinate, targetMap, authRef.current, canSetStartAtCoordinate),
    });

    const pending = getDRA(coordinate, null, targetMap); // clears the previous highlight

    // mark where the user clicked; distances in the panel are measured from here
    const debugSource = targetMap.get('debug').getSource();
    debugSource.remove('dra click');
    const marker = new Feature({ geometry: new Point(coordinate), name: 'dra click' });
    marker.setStyle(clickedPointStyle);
    debugSource.addFeature(marker);

    pending
      .then((dra) => {
        update({ dra });
        const picked = dra.candidates?.[0];
        if (picked && roadDataRequestRef.current === request) {
          picked.debugLine.setStyle(lineStyle2);
          targetMap.get('debug').getSource().addFeature(picked.debugLine);
        }
      })
      .catch((error) => update({ draError: error.message || 'unknown error' }));

    getITN(coordinate)
      .then((data) => {
        console.log('ITN data', data); // every line GBA returned, with all fields
        update({ itn: nearestLines(data?.features, coords, 1000), itnTruncated: truncation(data) });
      })
      .catch((error) => update({ itnError: error.message || 'unknown error' }));

    getRFI(coords)
      .then((data) => update({ rfi: nearestLines(data?.features, coords, 1000), rfiTruncated: truncation(data) }))
      .catch((error) => update({ rfiError: error.message || 'unknown error' }));

    getMunicipalityName(coords)
      .then((municipality) => update({ municipality: municipality || 'none' }))
      .catch((error) => update({ municipality: `lookup failed: ${error.message || 'unknown error'}` }));

    getTimezone(coords)
      .then((timezone) => update({ timezone: timezone || 'none' }))
      .catch((error) => update({ timezone: `lookup failed: ${error.message || 'unknown error'}` }));

    getReferences(coords)
      .then((references) => update({ references }))
      .catch((error) => update({ referencesError: error.message || 'unknown error' }));
  };

  const closeRoadData = () => {
    roadDataRequestRef.current = null;
    setRoadData(null);
    map?.get('debug').getSource().remove('dra lines');
    map?.get('debug').getSource().remove('dra click');
  };

  const contextHandler = (e) => {
    e.preventDefault();
    const event = eventRef.current; // updated event prop
    const authContext = authRef.current;
    const serviceAreaBoundaries = boundariesRef.current;
    if (event?.showHistory) {
      setContextMenu([]);
      return;
    }

    const feature = e.map.getFeaturesAtPixel(e.pixel, {
      layerFilter: (layer) => layer.listenForClicks,
    })[0];

    menuRef.current.style.left = (e.pixel[0] + 4) + 'px';
    menuRef.current.style.top = (e.pixel[1] + 4) + 'px';
    menuRef.current.style.visibility = undefined;

    const coordinate = e.coordinate;
    const pixel = e.pixel;
    const items = [];
    const userAreaIds = new Set(
      (authContext?.service_areas || []).map((id) => String(id))
    );

    // debugging: anywhere on the map, as it also explains why an event can't
    // be created at a point
    const getDataItem = {
      label: 'Get data',
      debugging: true,
      action: () => {
        setContextMenu([]);
        showRoadData(coordinate, pixel, e.map);
      }
    };

    if (userAreaIds.size === 0) {
      // user has no service areas, so no area permissions
      setContextMenu(feature ? [] : [getDataItem]);
      return [];
    };

    const authorizedBoundaries = Object.values(serviceAreaBoundaries || {}).filter((boundary) => (
      boundary?.geometry && userAreaIds.has(String(boundary.id))
    ));
    const clickPoint = new Point(g2ll(coordinate));
    const canCreateAtCoordinate = (!!authContext?.is_approver || (
      authorizedBoundaries.length > 0 &&
      authorizedBoundaries.some((boundary) => turf.booleanPointInPolygon(clickPoint.getCoordinates(), boundary.geometry))
    ));

    if (!feature) {
      if (!event.location.start?.name || (!event.showForm && !event.showHistory)) {
        if (canCreateAtCoordinate){
          items.push({
            label: 'Create incident',
            icon: faCirclePlus,
            action: () => {
              setContextMenu([]);
              dispatch({ type: 'reset form', value: () => getInitialEvent('Incident'), showForm: true });
              map.start = new PinFeature({
                style: 'start',
                geometry: new Point(coordinate),
                action: 'set start',
                isVisible: true,
                cursor: 'grab',
                canDrag: true,
              });
              map.pins.getSource().addFeature(map.start);
              map.getView().animate({ center: coordinate, duration: getMotion(250), easing: linear });
              applyPinLocationUpdate({ coordinate, pixel, map, }, map.start, dispatch);
            }

          }, {
            label: 'Create planned event',
            icon: faCirclePlus,
            action: () => {
              setContextMenu([]);
              dispatch({ type: 'reset form', value: () => getInitialEvent('Planned event'), showForm: true });
              map.start = new PinFeature({
                style: 'start',
                geometry: new Point(coordinate),
                action: 'set start',
                isVisible: true,
                cursor: 'grab',
                canDrag: true,
              });
              map.pins.getSource().addFeature(map.start);
              map.getView().animate({ center: coordinate, duration: getMotion(250), easing: linear });
              applyPinLocationUpdate({ coordinate, pixel, map, }, map.start, dispatch);
            }

          }, {
            label: 'Create road condition',
            icon: faCirclePlus,
            action: () => {
              setContextMenu([]);
              dispatch({ type: 'reset form', value: () => getInitialEvent('ROAD_CONDITION'), showForm: true });
              map.start = new PinFeature({
                style: 'start',
                geometry: new Point(coordinate),
                action: 'set start',
                isVisible: true,
                cursor: 'grab',
                canDrag: true,
              });
              map.pins.getSource().addFeature(map.start);
              map.getView().animate({ center: coordinate, duration: getMotion(250), easing: linear });
              applyPinLocationUpdate({ coordinate, pixel, map, }, map.start, dispatch);
            }
          });
        }

      } else if (!event.location.end?.name && event.showForm) {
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
              cursor: 'grab',
              canDrag: true,
            });
            map.pins.getSource().addFeature(map.end);
            map.getView().animate({ center: coordinate, duration: getMotion(250), easing: linear });
            applyPinLocationUpdate({ coordinate, pixel, map, }, map.end, dispatch);
          }
        });
      }
    }

    if (!feature) { items.push(getDataItem); }

    if (feature && feature !== map.location && feature !== map.route) {
      e.stopPropagation();
      const map = e.map; // necessary to bind map for callback below

      const raw = feature.get('raw');
      const activeOrPending = raw.status === 'Active' || !raw.approved;

      if (!event.showForm) {
        // No edit/view history for chainups yet
        if (activeOrPending && canCreateAtCoordinate && raw.type !== 'CHAIN_UP') {
          items.push({
            label: 'Edit event',
            icon: faPencil,
            action: () => {
              setContextMenu([]);
              selectFeature(map, feature);
              dispatch({ type: 'reset form', value: raw, showPreview: true, showForm: true });
            }
          });
        }

        if (raw.type !== 'CHAIN_UP') {
          items.push({
            label: 'View history',
            icon: faClock,
            action: () => {
              setContextMenu([]);
              selectFeature(map, feature);
              dispatch({ type: 'reset form', value: raw, showPreview: true, showForm: false, showHistory: true });
            }
          });
        }

        if (feature.get('raw').status === 'Active') {
          if (feature.get('raw').type === 'ROAD_CONDITION') {
            const pending = getPendingNextUpdate(raw);

            items.push({
              label: 'Reconfirm',
              icon: faArrowsRotate,
              disabled: !pending,
              action: () => {
                setContextMenu([]);
                if (pending) {
                  patch(
                    `${API_HOST}/api/events/${raw.id}`,
                    { timing: { nextUpdate: pending.toISOString() } },

                  ).then((updatedEvent) => {
                    updatedEvent = parseEventTimes(updatedEvent);
                    storeDispatch(eventSaved(updatedEvent));
                    dispatch({ type: 'show saved', value: updatedEvent });
                    setAlertContext({ type: 'success', message: 'Event reconfirmed' });

                  }).catch((error) => {
                    setAlertContext?.({ message: error.message });
                  });
                }
              }
            });
          }

          if (canCreateAtCoordinate) {
            items.push({
              label: 'Clear event',
              icon: faRoadCircleCheck,
              action: () => {
                setContextMenu([]);
                setClearing(raw);
                setClearOpen(true);
              }
            });
          }

        } else if (raw.approved) {
          items.push({
            label: 'Reactivate event',
            icon: faWavePulse,
            action: () => {
              setContextMenu([]);
              patch(
                `${API_HOST}/api/events/${raw.id}`,
                { status: 'Active' },

              ).then((updatedEvent) => {
                updatedEvent = parseEventTimes(updatedEvent);
                storeDispatch(eventSaved(updatedEvent));
                dispatch({ type: 'show saved', value: updatedEvent });
                setAlertContext({
                  type: 'success',
                  message: updatedEvent.approved ? 'Event reactivated' : 'Event reactivation requested',
                });

              }).catch((error) => {
                setAlertContext?.({ message: error.message });
              });
            }
          });
        }
      }

      items.push(
        {
          label: 'Dump feature to console',
          debugging: true,
          action: () => {
            console.log(feature);
            setContextMenu([]);
          }
        },
        {
          label: 'Dump event to console',
          debugging: true,
          action: () => {
            console.log(feature.get('raw') || feature?.paired.get('raw'));
            setContextMenu([]);
          }
        },
      );
    }

    setContextMenu(items);
  };

  const updateEventsOnMap = () => {
    const eventsLayer = map?.get('events');
    if (!eventsLayer) { return; }

    const state = store.getState();
    const eventIds = {};

    // Read fresh layers from the store
    const layers = state.visibleLayers;

    state.events.ids.forEach((id) => {
      const event = state.events.entities[id];
      addEvent(event, map, dispatch, layers);
      eventIds[event.id] = true;
    });

    // remove events no longer in the list of events
    const source = eventsLayer.getSource();
    source.getKeys().forEach((key) => {
      if (!key.startsWith('RIDE') && !key.startsWith('DBC')) { return; }
      if (!eventIds[key]) {
        const existing = source.get(key);
        source.unset(key, true);
        source.removeFeature(existing);
      }
    });
  }

  useEffect(() => {
    map?.get('events').getSource().getFeatures().forEach((feature) => {
      feature.set('visible', getVisibility(feature.get('raw'), visibleLayers));
    });
  }, [visibleLayers]);

  useEffect(() => {
    if (!map) { return; }
    map.on('contextmenu', contextHandler);
    addEventsLayer(map);

    // Sync from current store immediately once before subscription kicks in
    updateEventsOnMap();

    const unsubscribe = store.subscribe(updateEventsOnMap);

    // Cleanup
    return () => {
      unsubscribe();
      map.un('contextmenu', contextHandler);
    };
  }, [map]);

  // DBC22-8073: events are only served to users in an organization
  const isVerified = !!authContext?.is_verified;
  useEffect(() => {
    if (!map || !isVerified) { return; }

    storeDispatch(refreshEvents());
    const interval = setInterval(
      () => storeDispatch(refreshEvents()),
      Number(EVENT_POLLING_REFRESH) || 10000,
    );

    return () => clearInterval(interval);
  }, [map, isVerified, storeDispatch]);

  const needsApproval = (clearing?.is_closure || clearing?.details.severity === 'Major') && !authContext.is_approver;

  function clearEvent(id) {
    setClearOpen(false);
    patch(
      `${API_HOST}/api/events/${id}`,
      { status: 'Inactive' },

    ).then((updatedEvent) => {
      updatedEvent = parseEventTimes(updatedEvent);
      storeDispatch(eventSaved(updatedEvent));
      dispatch({ type: 'show saved', value: updatedEvent });
      setAlertContext({
        type: 'success',
        message: updatedEvent.approved ? 'Event cleared' : 'Event clearing requested',
      });
      setTimeout(() => {
        const feature = map.get('events').getSource().get(id);
        if (!feature) { return; }
        feature.set('visible', getVisibility(updatedEvent, visibleLayers));
        feature.updateStyles();
        feature.changed();
      }, CLEARING_TIMEOUT + 1000);

    }).catch((error) => {
      setAlertContext?.({ message: error.message });
    });
  }

  return (
    <>
      <ContextMenu ref={menuRef} options={contextMenu} setContextMenu={setContextMenu} narrow={event.showForm} />
      <RoadDataPanel data={roadData} onClose={closeRoadData} />
      <ConfirmDialog
        open={clearOpen}
        title={`Clear ${clearing?.id}?`}
        confirmLabel={needsApproval ? 'Submit' : 'Clear event'}
        confirmIcon={faTrashCan}
        danger
        onConfirm={() => clearEvent(clearing?.id)}
        onCancel={() => setClearOpen(false)}
      >
        Are you sure you want to { needsApproval ? 'submit this event to be cleared' : 'clear this event'}?
      </ConfirmDialog>
    </>
  );
}
