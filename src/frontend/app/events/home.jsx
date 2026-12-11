// React
import { useCallback, useContext, useEffect, useReducer, useRef, useState } from 'react';

// Navigation
import { useLocation, useNavigate } from 'react-router';
import { useDispatch, useSelector } from 'react-redux';
import { createSelector } from '@reduxjs/toolkit';

// OpenLayers
import { boundingExtent, getCenter } from 'ol/extent';

// Internal imports
import Map from '../components/Map';
import {
  BoundariesLayer, DmsLayer, EventsLayer, PinsLayer
} from '../components/Map/layers';
import { clearPins } from '../components/Map/layers/Pins';
import Layers from './Layers';
import { AlertContext, AuthContext, MapContext } from '../contexts';
import { ll2g, selectFeature } from '../components/Map/helpers.js';
import Tabs from '../shared/Tabs';
import Bubble from '../shared/Bubble';
import RequestOrgForm from '../users/forms/requestOrg';

import EventForm, { getInitialEvent, getVisibilityLayer } from './forms';
import reducer from './forms/reducer';
import Dms from './Dms';
import Preview from './Preview';
import Queue from './Queue';
import Events from './Events';

import { set } from '../slices';
import { memoizedPending } from '../slices/events';
import { selectAllServiceAreaBoundaries } from '../slices/serviceAreaBoundaries';

// Styling
import './home.scss';

export function meta() {
  return [
    { title: "RIDE Events" },
  ];
}


export default function Home() {
  /* Navigation */
  const navigate = useNavigate();
  const location = useLocation();
  // DBC22-7472: an event to open for editing, from the Avalanche page; router
  // state, since layout.jsx clears the query string
  const editId = location.state?.editId;

  /* Hooks */
  // Contexts
  const { setAlertContext } = useContext(AlertContext);
  const { authContext } = useContext(AuthContext);

  // Refs
  const mapRef = useRef();
  const modalRef = useRef();

  // States
  const [ map, setMap ] = useState(null);
  const [ preview, setPreview ] = useState(true);
  const [ event, dispatch ] = useReducer(reducer, getInitialEvent());
  const [ sign, setSign ] = useState(null);
  const [ computed, setComputed ] = useState(null);

  const [ requestingOrg, setRequestingOrg ] = useState(false);

  // Selectors
  const storeDispatch = useDispatch();
  const visibleLayers = useSelector(state => state.visibleLayers);
  // replaced on every read of the events list
  const eventsRead = useSelector(state => state.events.byId);
  const [ firstEventsRead ] = useState(eventsRead);
  const serviceAreaBoundaries = useSelector(selectAllServiceAreaBoundaries);
  const pending = createSelector(
    [memoizedPending],
    (events) => events.filter((event) => (authContext.service_areas || []).includes(event.service_area)),
  );

  // Effects
  useEffect(() => {
    if (!authContext) { return; }

    if (authContext.loginStateKnown) {
      if (!authContext.username) {
        // Redirect to landing page if not logged in
        // TODO: redirect back to this page after login, not required since this is the only page
        navigate('/');

      } else if (authContext.request_organization) {
        setRequestingOrg(true);
      }
    }
  }, [authContext]);

  useEffect(() => {
    if (!map) { return; }

    mapRef.current = map;
  }, [map]);

  const centerMap = useCallback((coords) => {
    if (!map || !coords ) { return; }
    if (!Array.isArray(coords[0])) { coords = [coords]; }
    coords = coords.filter(Boolean) // filter undefined elements, such as if end isn't set
    coords = coords.map((pair) => pair[0] > -180 ? ll2g(pair): pair);
    const extent = boundingExtent(coords);

    if (coords.length > 1) {
      map.getView().fit(extent, { duration: 300, padding: [100, 250, 100, 250]});
    } else {
      map.getView().animate({ center: getCenter(extent), duration: 300 });
    }
  }, [map]);

  // Once the event is on the map: its layer on, selected, its Edit panel open and
  // the map centred on it. It is looked for again after each read of the list
  // until a read since the page opened doesn't have it.
  useEffect(() => {
    if (!map || !editId) { return; }

    const feature = map.get('events')?.getSource().get(editId);
    const raw = feature?.get('raw');
    const active = raw && (raw.status === 'Active' || !raw.approved);

    if (active) {
      storeDispatch(set({ [getVisibilityLayer(raw)]: true }));
      selectFeature(map, feature);
      dispatch({ type: 'reset form', value: raw, showPreview: true, showForm: true });
      centerMap(raw.location.start.coords);

    } else if (eventsRead === firstEventsRead) {
      return;

    } else {
      setAlertContext({ type: 'info', message: 'This event is no longer active' });
    }

    navigate(location.pathname, { replace: true, state: null });
  }, [
    map, editId, eventsRead, firstEventsRead, centerMap, dispatch, storeDispatch, setAlertContext, navigate,
    location.pathname,
  ]);

  const cancel = () => {
    clearPins(map);
    dispatch({ type: 'reset form', cancel: true });
  }

  const clickHandler = (e, event) => {
    if (event.showForm) {
      return;
    }

    const feature = e.map.getFeaturesAtPixel(e.pixel,{
      layerFilter: (layer) => layer.listenForClicks,
    })[0];

    if (feature?.noSelect || feature?.get('noSelect')) { return; }

    if (feature?.get('type') === 'sign') {
      selectFeature(e.map, feature);
      dispatch({ type: 'reset form' });
      setSign(feature.get('raw'));
      e.map.route.getGeometry().setCoordinates([]);
    } else if (feature?.styleState) { // new selection
      selectFeature(e.map, feature);
      const raw = feature.get('raw');
      dispatch({ type: 'reset form', value: raw, showPreview: true, showForm: false });
    } else if (e.map.selectedFeature) { // deselect existing selection
      selectFeature(e.map, null);
      dispatch({ type: 'reset form' });
      setSign(null);
      e.map.route.getGeometry().setCoordinates([]);
    }
  }

  const showPreview = event.showPreview && (event.location.start.name || event.type === 'CHAIN_UP');
  const showLayers = !showPreview && !sign;
  if (requestingOrg) {
    modalRef.current?.showModal();
  } else {
    modalRef.current?.close();
  }

  const hasOrganization = (authContext.service_areas || []).length > 0;

  return authContext.loginStateKnown && authContext.username && (
    <div className="events-home">
      { hasOrganization &&
        <div className="panel">
          <h3>Events</h3>
          <Tabs>
            <Tabs.Tab name='active' label='Active'>
              <Events dispatch={dispatch} goToFunc={centerMap} map={mapRef.current} current={event} />
            </Tabs.Tab>

            <Tabs.Tab name='queue' label={
              <span>
                Awaiting Approval
                <Bubble classes={'num'} selector={pending} />
              </span>
            }>
              <Queue dispatch={dispatch} goToFunc={centerMap} map={mapRef.current} />
            </Tabs.Tab>
          </Tabs>

          { (event.showForm || event.showHistory) && event.location.start.name &&
            <div className="form-overlay">
              <EventForm
                map={mapRef.current}
                preview={() => setPreview(!preview)}
                cancel={cancel}
                event={event}
                eventDispatch={dispatch}
                computed={computed}
                visibleLayers={visibleLayers}
                serviceAreaBoundaries={serviceAreaBoundaries}
                goToFunc={centerMap}
                setAlertContext={setAlertContext} />
            </div>
          }
        </div>
      }

      <MapContext.Provider value={{ map, setMap }}>
        <Map dispatch={dispatch} event={event} clickHandler={clickHandler}>
          <PinsLayer event={event} dispatch={dispatch} />
          <BoundariesLayer />
          <DmsLayer event={event} dispatch={dispatch} />
          <EventsLayer event={event} dispatch={dispatch} />
          { showLayers && <Layers /> }
        </Map>
      </MapContext.Provider>

      { showPreview &&
        <Preview
          event={event}
          dispatch={dispatch}
          preview={() => setPreview(!preview)}
          onComputed={setComputed}
          mapRef={mapRef} />
      }

      { !showPreview && sign &&
        <Dms sign={sign} close={() => { selectFeature(map); setSign(null) }} />
      }

      <dialog className="modal" ref={modalRef}>
        <RequestOrgForm setRequestingOrg={setRequestingOrg} />
      </dialog>
    </div>
  );
}
