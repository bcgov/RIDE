import { useContext, useEffect, useState, useRef } from 'react';
import { useSelector, useDispatch, useStore } from 'react-redux';

import * as turf from '@turf/turf';

import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";
import { faTrashCan, faXmark } from '@fortawesome/pro-regular-svg-icons';

import GeoJSON from 'ol/format/GeoJSON.js';
import VectorLayer from 'ol/layer/Vector';
import VectorSource from 'ol/source/Vector';
import { linear } from 'ol/easing';
import { GeometryCollection, LineString, MultiPolygon, Point, Polygon } from 'ol/geom';
import { Icon, Style } from 'ol/style';

import { AlertContext, AuthContext, MapContext } from '../../../contexts.js';

import { g2ll, ll2g, selectFeature } from '../helpers.js';
import RideFeature, { PinFeature } from '../feature.js';
import ContextMenu from '../../../events/ContextMenu.jsx';
import { getInitialEvent } from '../../../events/forms/index.jsx';

import {
  API_HOST, CLEARING_TIMEOUT, EVENT_POLLING_REFRESH, GBA_URL, GBA_CLIENT_ID,
} from '../../../env.js';
import { getIconAndStroke } from '../../../events/icons/index.js';
import { getPendingNextUpdate } from '../../../shared/helpers.js';
import { applyPinLocationUpdate } from './Pins';
import { patch } from '../../../shared/helpers.js';

import { refreshEvents } from '../../../slices/events.js';
import { selectAllServiceAreaBoundaries } from '../../../slices/serviceAreaBoundaries.js';


async function getITN() {
  const params = new URLSearchParams({
    service: 'WFS',
    version: '2.0.0',
    request: 'GetFeature',
    typeNames: 'gba:TRANSPORT_LINE',
    outputFormat: 'application/json',
    count: 100,
    srsName: 'EPSG:4326',
    cql_filter: `INTERSECTS(GEOMETRY, POLYGON((1363993.743559985 583988.9433947466, 1364292.6457295404 583889.948206027, 1364433.7618294405 583609.0724174073, 1364334.4268002845 583310.8492393605, 1364052.8286017296 583169.9736149553, 1363753.9248018845 583268.9685916798, 1363612.8103458255 583549.8444045102, 1363712.1470052744 583848.0677945605, 1363993.743559985 583988.9433947466)))`,
  });
  return fetch(`${GBA_URL}?${params}`, {
    method: 'get',
    mode: 'no-cors',
    credentials: 'include',
    headers: {
      'with-credentials': true,
      'x-api-key': `'${GBA_CLIENT_ID}'`,
      'Accept': 'application/json',
      'User-Agent' : 'My-App',
    }
  }).then((response) => response.json())
    .then((data) => data);
}


export function addEvent(event, map, dispatch, visibleLayers) {
  event = structuredClone(event);
  const source = map.get('events').getSource();
  const eventOnMap = source.get(event.id);

  const inFuture = new Date(event.timing.startTime) > new Date();
  if (eventOnMap) {
    if (event.version <= eventOnMap.get('version') &&
        (!eventOnMap.get('inFuture') || inFuture)) {
      return; // no update to make to existing feature
    }

    source.unset(event.id, true);
    source.removeFeature(eventOnMap);
  }

  let coords = event.location.start.coords;
  if (Array.isArray(coords[0])) { coords = coords[0]; }
  const g = event.geometry.geometries;

  let start, mid, route;
  g.forEach((geo) => {
    if (geo.type === 'Point') {
      if (!start) {
        start = ll2g(geo.coordinates);
      }
    } else if (geo.type === 'LineString') {
      route = turf.lineString(geo.coordinates);
      mid = ll2g(turf.along(route, turf.length(route) / 2).geometry.coordinates);
    }
  });
  if (!start) { start = ll2g(coords); }

  const styles = {};
  ['static', 'hover', 'active'].forEach((state) => {
    const [icon, stroke, scale] = getIconAndStroke(event, state);
    styles[state] = [new Style({ image: new Icon({ src: icon, scale }), ...stroke, })];
  });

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
    if (event.type === 'ROAD_CONDITION') {
      if (Array.isArray(event.polygon[0][0])) {
        const polygons = event.polygon.map((polygon) => polygon.map((latLng) => ll2g(latLng)))
        gg.push(new MultiPolygon([polygons]));
      } else {
        gg.push(new Polygon([event.polygon.map((latLng) => ll2g(latLng))]));
      }
    } else {
      gg.push(new LineString(route.geometry.coordinates.map((latLng) => ll2g(latLng))));
    }
    feature.getGeometry().setGeometries(gg);
  }
  source.set(event.id, feature, true);
  source.addFeature(feature);

  if (map.selectedFeature && map.selectedFeature.getId() === event.id) {
    dispatch({ type: 'update event', value: event})
  }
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
  const modalRef = useRef();
  const [ clearing, setClearing ] = useState();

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

    menuRef.current.style.left = (e.pixel[0] - 1) + 'px';
    menuRef.current.style.top = (e.pixel[1] - 1) + 'px';
    menuRef.current.style.visibility = undefined;

    const coordinate = e.coordinate;
    const pixel = e.pixel;
    const items = [];
    const userAreaIds = new Set(
      (authContext?.service_areas || []).map((id) => String(id))
    );

    if (userAreaIds.size === 0) {
      return []; // user has no organization, so no area permissions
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
            action: () => {
              setContextMenu([]);
              dispatch({ type: 'reset form', value: () => getInitialEvent('Incident'), showPreview: true, showForm: true });
              map.start = new PinFeature({
                style: 'start',
                geometry: new Point(coordinate),
                action: 'set start',
                isVisible: true,
                cursor: 'grab',
                canDrag: true,
                ignorePreview: true,
              });
              map.pins.getSource().addFeature(map.start);
              map.getView().animate({ center: coordinate, duration: 250, easing: linear });
              applyPinLocationUpdate({ coordinate, pixel, map, }, map.start, dispatch);
            }

          }, {
            label: 'Create planned event',
            action: () => {
              setContextMenu([]);
              dispatch({ type: 'reset form', value: () => getInitialEvent('Planned event'), showPreview: true, showForm: true });
              map.start = new PinFeature({
                style: 'start',
                geometry: new Point(coordinate),
                action: 'set start',
                isVisible: true,
                cursor: 'grab',
                canDrag: true,
                ignorePreview: true,
              });
              map.pins.getSource().addFeature(map.start);
              map.getView().animate({ center: coordinate, duration: 250, easing: linear });
              applyPinLocationUpdate({ coordinate, pixel, map, }, map.start, dispatch);
            }

          }, {
            label: 'Create road condition',
            action: () => {
              setContextMenu([]);
              dispatch({ type: 'reset form', value: () => getInitialEvent('ROAD_CONDITION'), showPreview: true, showForm: true });
              map.start = new PinFeature({
                style: 'start',
                geometry: new Point(coordinate),
                action: 'set start',
                isVisible: true,
                cursor: 'grab',
                canDrag: true,
                ignorePreview: true,
              });
              map.pins.getSource().addFeature(map.start);
              map.getView().animate({ center: coordinate, duration: 250, easing: linear });
              applyPinLocationUpdate({ coordinate, pixel, map, }, map.start, dispatch);
            }
          }, {
            label: 'Get ITN data',
            debugging: true,
            action: () => {
              setContextMenu([]);
              getITN();
            }
          });
        }

      } else if (!event.location.end?.name && event.showForm) {
        items.push({
          label: 'Add end point',
          action: () => {
            setContextMenu([]);
            map.end = new PinFeature({
              style: 'end',
              geometry: new Point(coordinate),
              action: 'set end',
              isVisible: true,
              cursor: 'grab',
              canDrag: true,
              ignorePreview: true,
            });
            map.pins.getSource().addFeature(map.end);
            map.getView().animate({ center: coordinate, duration: 250, easing: linear });
            applyPinLocationUpdate({ coordinate, pixel, map, }, map.end, dispatch);
          }
        });
      }
    }

    if (feature && feature !== map.location) {
      e.stopPropagation();
      const map = e.map; // necessary to bind map for callback below

      const raw = feature.get('raw');
      const activeOrPending = raw.status === 'Active' || !raw.approved;

      if (!event.showForm) {
        // No edit/view history for chainups yet
        if (activeOrPending && canCreateAtCoordinate && raw.type !== 'CHAIN_UP') {
          items.push({
            label: 'Edit event',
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
              disabled: !pending,
              action: () => {
                setContextMenu([]);
                if (pending) {
                  patch(
                    `${API_HOST}/api/events/${raw.id}`,
                    { timing: { nextUpdate: pending.toISOString() } },

                  ).then((updatedEvent) => {
                    feature.set('raw', updatedEvent);
                    dispatch({ type: 'reset form', value: updatedEvent, showPreview: true, showForm: false });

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
              action: () => {
                setContextMenu([]);
                setClearing(raw);
                modalRef.current.showModal();
              }
            });
          }

        } else if (raw.approved) {
          items.push({
            label: 'Reactivate event',
            action: () => {
              setContextMenu([]);
              patch(
                `${API_HOST}/api/events/${raw.id}`,
                { status: 'Active' },

              ).then((updatedEvent) => {
                feature.set('raw', updatedEvent);
                dispatch({ type: 'reset form', value: updatedEvent, showPreview: true, showForm: false });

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
    modalRef.current?.close();
    patch(
      `${API_HOST}/api/events/${id}`,
      { status: 'Inactive' },

    ).then((updatedEvent) => {
      map.get('events').getSource().get(id).set('raw', updatedEvent);
      dispatch({ type: 'reset form', value: updatedEvent, showPreview: true, showForm: false });
      setAlertContext({
        type: 'success',
        message: updatedEvent.approved ? 'Event cleared' : 'Event clearing requested',
      });
      setTimeout(() => {
        const feature = map.get('events').getSource().get(id);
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
      <ContextMenu ref={menuRef} options={contextMenu} setContextMenu={setContextMenu} myevent={event} />
      <dialog className="clear-modal" ref={modalRef}>
        <div className="header">Clear {clearing?.id}</div>
        <div className="body">
          <p>Are you sure you want to { needsApproval ? 'submit this event to be cleared' : 'clear this event'}?</p>
        </div>
        <div className="buttons">
          <button
            type="button"
            className='primary'
            onClick={() => clearEvent(clearing?.id)}
          >
            <FontAwesomeIcon icon={faTrashCan} />
            { needsApproval ? 'Submit' : 'Clear event'}
          </button>
          <button
            type="button"
            onClick={() => modalRef.current?.close()}
          >
            <FontAwesomeIcon icon={faXmark} />
            Cancel
          </button>
        </div>
      </dialog>
    </>
  );
}
