// React
import {
  use, useEffect, useLayoutEffect, useReducer, useRef, useState, useSyncExternalStore,
} from 'react';

// Navigation
import { useLocation, useNavigate, useSearchParams } from 'react-router';
import { shallowEqual, useDispatch, useSelector } from 'react-redux';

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
import { getMotion, ll2g, selectFeature } from '../components/Map/helpers.js';
import useSteadyMap from '../components/Map/useSteadyMap';
import SlidePanel from '../components/shared/SlidePanel';
import Tabs from '../shared/Tabs';
import RequestOrgForm from '../users/forms/requestOrg';

import EventForm, { getVisibilityLayer } from './forms';
import openReducer, { getLastOpen, getNothingOpen } from './openReducer';
import Dms from './Dms';
import Preview from './Preview';
import Queue from './Queue';
import Events from './Events';
import TabTitle from './TabTitle';
import useComputedText from './useComputedText';

import { set } from '../slices';
import { memoizedPending, selectAllEvents, selectEventsLoaded } from '../slices/events';
import { editsOnAvalanchePage } from '../shared/data/avalanche';
import { rememberReturnPath } from '../shared/helpers';
import { selectAllServiceAreaBoundaries } from '../slices/serviceAreaBoundaries';

// Styling
import './home.scss';

const PAGE_TITLE = 'RIDE Events';

export function meta() {
  return [
    { title: PAGE_TITLE },
  ];
}

const NO_EVENTS = [];
const NO_IDS = [];

// Narrower than this, Map options reach over the middle of the map
const CROWDED_WIDTH = 760;

// Windows with room for a preview beside the lists, another at the right edge and some of the map
const ROOM_FOR_TWO = '(min-width: 1440px)';

// Windows where a preview at the right edge covers the map, as in home.scss
const NO_ROOM_FOR_MAP = '(max-width: 1023px)';

const watchRoom = (onChange) => {
  const query = window.matchMedia(ROOM_FOR_TWO);
  query.addEventListener('change', onChange);
  return () => query.removeEventListener('change', onChange);
};

export default function Home() {
  /* Navigation */
  const navigate = useNavigate();
  const { pathname, state: locationState } = useLocation();
  const editId = locationState?.editId;  // an event to open for editing, from the Avalanche page
  const [ searchParams, setSearchParams ] = useSearchParams();

  /* Hooks */
  // Contexts
  const { setAlertContext } = use(AlertContext);
  const { authContext } = use(AuthContext);

  // Refs
  const mapRef = useRef();
  const panelRef = useRef();
  const previewRef = useRef();  // the preview beside the lists
  const pickedRef = useRef();  // the preview at the right edge
  const editedRef = useRef(null);  // the event in the form, or that was in it last
  const linkedEventId = useRef(searchParams.get('event'));  // DBC22-7322: "View on RIDE" links

  // States
  const [ map, setMap ] = useState(null);
  const [ open, dispatch ] = useReducer(openReducer, null, getNothingOpen);
  const { event, picked, sign } = open;

  const [ requestingOrg, setRequestingOrg ] = useState(false);

  // Selectors
  const storeDispatch = useDispatch();
  const visibleLayers = useSelector(state => state.visibleLayers);
  const serviceAreaBoundaries = useSelector(selectAllServiceAreaBoundaries);
  // DBC22-7322: only the versions of the event to open, and only until it's opened,
  // so polls don't re-render the page
  const idToOpen = linkedEventId.current || editId;
  const versionsToOpen = useSelector(
    (state) => idToOpen ? selectAllEvents(state).filter((e) => e.id === idToOpen) : NO_EVENTS,
    shallowEqual,
  );
  const eventsLoaded = useSelector(selectEventsLoaded);
  // Replaced on every read of the events
  const eventsRead = useSelector((state) => editId ? state.events.byId : null);
  const [ firstEventsRead ] = useState(eventsRead);
  const pendingIds = useSelector((state) => memoizedPending(state)
    .filter((event) => (authContext.service_areas || []).includes(event.service_area))
    .map((event) => event.id), shallowEqual);

  // What is open: beside the lists, the form, on either of its tabs, and a preview; at the
  // right edge, a preview or a sign picked on the map
  const hasOrganization = (authContext.service_areas || []).length > 0;
  const formOpen = !!((event.showForm || event.showHistory) && (event.location.start.name || event.location.avalanche));
  const showPreview = event.showPreview && (!!event.location.start.name || event.type === 'CHAIN_UP');
  const showRight = !!(picked || sign);

  // Without room for both, the one opened last stays, also when the window gets narrower
  const hasRoom = useSyncExternalStore(watchRoom, () => window.matchMedia(ROOM_FOR_TWO).matches);
  if (!hasRoom && showPreview && showRight) { dispatch({ type: 'keep last' }); }

  const lastOpen = getLastOpen(open) === 'right' ? picked || sign : event;

  // The map highlights what was opened last or, once that is closed, what else is open.
  // Before useSteadyMap, which keeps the highlighted one in view
  useLayoutEffect(() => {
    const layer = map?.get(lastOpen === sign ? 'dms' : 'events');
    if (layer) { selectFeature(map, layer.getSource().get(lastOpen.id)); }
  }, [map, lastOpen.id, formOpen]);

  // Asked for here, as the form checks its length with the preview closed too
  const computed = useComputedText((formOpen && event.location.start.name) || showPreview ? event : null);

  const panels = [showPreview && 'left', showRight && 'right'].filter(Boolean).join(' ');
  const { isCrowded, onOpened } = useSteadyMap(map, panels, () => {
    const geometry = map.selectedFeature?.getGeometry();
    if (geometry) { return (geometry.getGeometries?.()[0] || geometry).getCoordinates(); }
    const { coords } = event.location.start;
    return coords && ll2g(Array.isArray(coords[0]) ? coords[0] : coords);
  }, CROWDED_WIDTH);
  const coversEvent = isCrowded && (formOpen || showPreview);

  // Effects
  // A form that closes takes the focus with it. Where the preview stays, as for an event that
  // is cleared or reconfirmed, that gets it, once a preview that opens now is on the page.
  // Otherwise it goes to the button on the event's card that opens the form, or to the heading
  // when the open list has no such card
  useEffect(() => {
    if (formOpen) {
      editedRef.current = event;
      return;
    }
    if (!editedRef.current) { return; }

    const frame = requestAnimationFrame(() => {
      if (!document.activeElement.matches('body, [inert] *')) { return; }
      if (showPreview) {
        previewRef.current?.focus({ preventScroll: true });
        return;
      }

      const button = [...panelRef.current?.querySelectorAll('.event-card-edit, .event-card-review') || []]
        .find((el) => el.dataset.id === editedRef.current.id && el.offsetParent);
      (button || panelRef.current?.querySelector('h1'))?.focus({ preventScroll: true });
      // A saved event can be further down the list. Only the keyboard goes on from there
      if (button?.matches(':focus-visible')) { button.scrollIntoView({ block: 'nearest' }); }
    });
    return () => cancelAnimationFrame(frame);
  }, [formOpen]);

  const canReview = authContext.is_approver || authContext.is_superuser;

  useEffect(() => {
    if (!authContext) { return; }

    if (authContext.loginStateKnown) {
      if (!authContext.username) {
        // Redirect to landing page if not logged in, returning here after login
        rememberReturnPath();
        navigate('/', { replace: true });

      } else if (authContext.request_organization) {
        setRequestingOrg(true);
      }
    }
  }, [authContext]);

  useEffect(() => {
    if (!map) { return; }

    mapRef.current = map;
  }, [map]);

  const centerMap = (coords) => {
    if (!map || !coords ) { return; }
    if (!Array.isArray(coords[0])) { coords = [coords]; }
    coords = coords.filter(Boolean) // filter undefined elements, such as if end isn't set
    coords = coords.map((pair) => pair[0] > -180 ? ll2g(pair): pair);
    const extent = boundingExtent(coords);

    if (coords.length > 1) {
      // Narrow maps have no room for the full padding
      const inset = Math.min(250, map.getSize()[0] / 4);
      map.getView().fit(extent, { duration: getMotion(300), padding: [100, inset, 100, inset]});
    } else {
      map.getView().animate({ center: getCenter(extent), duration: getMotion(300) });
    }
  }

  // An event opened from outside the page: its preview, its form if it can be edited, and the map on it
  const openEvent = (value, showForm) => {
    centerMap(value.location.start.coords);
    dispatch({ type: 'reset form', value, showPreview: true, showForm, fromMap: !hasOrganization });
    selectFeature(map, map.get('events')?.getSource().get(value.id));
  };

  // DBC22-7322: open the event linked from a notification email
  useEffect(() => {
    const id = linkedEventId.current;
    if (!id || !map || !authContext.username || !eventsLoaded) { return; }

    linkedEventId.current = null;
    setSearchParams((params) => { params.delete('event'); return params; }, { replace: true });

    const linked = versionsToOpen.find((e) => e.latest) || versionsToOpen[0];
    if (!linked) {
      setAlertContext({ message: `Event ${id} is no longer shown in RIDE. It may have been cleared.` });
      return;
    }

    if (linked.type === 'CHAIN_UP' && authContext.is_superuser) {
      navigate('/chainups/', { replace: true });  // Back would follow the link again
      return;
    }

    // Same as editing from the events list or reviewing from the queue; like
    // the map menu, cleared events and events outside the user's service
    // areas (which the API won't let them save) open preview only
    const isPending = linked.latest && !linked.latest_approved;
    const activeOrPending = linked.status === 'Active' || !linked.approved;
    // The form only shows for users with an organization (hasOrganization)
    const userAreas = authContext.service_areas || [];
    const inUserAreas = userAreas.length > 0 && (authContext.is_superuser || userAreas.includes(linked.service_area));
    const showForm = linked.type !== 'CHAIN_UP' && inUserAreas && activeOrPending && (!isPending || canReview);
    if (showForm && editsOnAvalanchePage(linked, authContext)) {
      // In place of the link, which Back would follow again
      navigate('/avalanche/', { replace: true, state: { openId: linked.id } });
      return;
    }
    openEvent(linked, showForm);
  }, [map, versionsToOpen, eventsLoaded, authContext]);

  // An event added on the map, sent here by the Avalanche page. The events may have been read
  // some time ago, so it waits for them to be read again
  useEffect(() => {
    if (!editId || !map || !authContext.username || eventsRead === firstEventsRead) { return; }

    navigate(pathname, { replace: true, state: null });

    const sent = versionsToOpen.find((e) => e.latest) || versionsToOpen[0];
    if (!sent || (sent.status !== 'Active' && sent.approved)) {
      setAlertContext({ type: 'info', message: 'This event is no longer active' });
      return;
    }

    storeDispatch(set({ [getVisibilityLayer(sent)]: true }));
    openEvent(sent, hasOrganization);
  }, [map, editId, eventsRead, versionsToOpen, authContext]);

  // savedId: of the event that was saved, which a new one has from then on
  const cancel = (e, savedId) => {
    if (savedId) { editedRef.current = { id: savedId }; }
    clearPins(map);
    dispatch({ type: 'reset form', cancel: true });
  }

  const clickHandler = (e, event) => {
    if (event.showForm || event.showHistory) {
      return;
    }

    const feature = e.map.getFeaturesAtPixel(e.pixel,{
      layerFilter: (layer) => layer.listenForClicks,
    })[0];

    if (feature?.noSelect || feature?.get('noSelect')) { return; }

    if (feature?.get('type') === 'sign') {
      selectFeature(e.map, feature);
      dispatch({ type: 'pick sign', value: feature.get('raw') });
      e.map.route.getGeometry().setCoordinates([]);
    } else if (feature?.styleState) { // new selection
      selectFeature(e.map, feature);
      const raw = feature.get('raw');
      dispatch({ type: 'reset form', value: raw, showPreview: true, showForm: false, fromMap: true });
    } else if (e.map.selectedFeature) { // deselect existing selection
      selectFeature(e.map, null);
      dispatch({ type: 'close last' });
      e.map.route.getGeometry().setCoordinates([]);
    }
  }

  const closePreview = () => {
    dispatch(formOpen ? { type: 'set', value: { showPreview: false } } : { type: 'reset form' });
  };

  // From the preview itself, which has given the focus back to where it was opened from. The
  // lists can't take it under the form, so then it goes to the form's Preview button
  const onPreviewClose = () => {
    if (formOpen && previewRef.current?.contains(document.activeElement)) {
      panelRef.current?.querySelector('.form-overlay .ride-panel-actions button')?.focus({ preventScroll: true });
    }
    closePreview();
  };

  const closePicked = () => dispatch({ type: 'close picked' });

  // Where the preview covers the map, it covers the search field that the event was chosen in
  // too. It takes the focus then, and gives it back as it closes
  const onPickedOpened = () => {
    onOpened();
    const isCovered = hasOrganization && window.matchMedia(NO_ROOM_FOR_MAP).matches;
    if (isCovered && document.activeElement.closest('.map-container')) {
      pickedRef.current?.focus({ preventScroll: true });
    }
  };

  // From the lists. An event opened there with the keyboard takes the focus to its preview, which
  // is on the page by the next frame and far down the list; closing that gives it back to the card
  const focusPreview = () => requestAnimationFrame(() => previewRef.current?.focus({ preventScroll: true }));
  const closeOpened = ({ id }) => id === picked?.id ? closePicked() : closePreview();

  /* Rendering */
  // The list outlines the event beside it and the one picked on the map
  const openIds = [event.id, picked?.id];

  // Main Component
  return authContext.loginStateKnown && authContext.username && (
    <div className="events-home">
      <TabTitle page={PAGE_TITLE} approvals={canReview ? pendingIds : NO_IDS} />

      {/* The panel shows the heading to users who have one */}
      { !hasOrganization && <h1 className="sr-only">Events</h1> }

      { hasOrganization &&
        <div className="panel" ref={panelRef}>
          <h1 tabIndex={-1}>Events</h1>
          <Tabs label='Events' cropped inert={formOpen}>
            <Tabs.Tab name='active' label='Active'>
              <Events dispatch={dispatch} goToFunc={centerMap} map={map} openIds={openIds} onOpened={focusPreview} onClose={closeOpened} />
            </Tabs.Tab>

            <Tabs.Tab name='queue' label='Awaiting approval' count={pendingIds.length}>
              <Queue dispatch={dispatch} goToFunc={centerMap} map={map} openIds={openIds} onOpened={focusPreview} onClose={closeOpened} />
            </Tabs.Tab>
          </Tabs>

          <SlidePanel open={formOpen} side="left" className="form-overlay">
            { formOpen &&
              <EventForm
                map={map}
                cancel={cancel}
                event={event}
                eventDispatch={dispatch}
                computed={computed}
                visibleLayers={visibleLayers}
                serviceAreaBoundaries={serviceAreaBoundaries}
                goToFunc={centerMap}
                setAlertContext={setAlertContext} />
            }
          </SlidePanel>
        </div>
      }

      <SlidePanel open={showPreview} side="left" beside onOpened={onOpened} className="preview-slot preview-slot--left">
        { showPreview &&
          <Preview key={event.id} ref={previewRef} event={event} onClose={onPreviewClose} computed={computed} mapRef={mapRef} />
        }
      </SlidePanel>

      <MapContext.Provider value={{ map, setMap }}>
        <Map dispatch={dispatch} event={event} clickHandler={clickHandler}>
          <PinsLayer event={event} dispatch={dispatch} />
          <BoundariesLayer />
          <DmsLayer event={event} dispatch={dispatch} />
          <EventsLayer event={event} dispatch={dispatch} />
          { !showRight && <Layers coveredEvent={coversEvent ? event.id || 'new' : null} /> }
        </Map>
      </MapContext.Provider>

      <SlidePanel open={showRight} beside onOpened={onPickedOpened} className="preview-slot preview-slot--right">
        { picked && <Preview key={picked.id} ref={pickedRef} event={picked} onClose={closePicked} /> }
        { sign && <Dms key={sign.id} sign={sign} close={closePicked} /> }
      </SlidePanel>

      <RequestOrgForm open={requestingOrg} setRequestingOrg={setRequestingOrg} />
    </div>
  );
}
