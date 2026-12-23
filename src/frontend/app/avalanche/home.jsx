// React
import { use, useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { useDispatch, useSelector } from 'react-redux';

// Navigation
import { useLocation, useNavigate } from 'react-router';

// Internal imports
import { AlertContext, AuthContext } from '../contexts';
import { EVENT_POLLING_REFRESH } from '../env.js';
import { ONE_MINUTE_MS } from '../shared';
import { clearEvent, getAvalancheEvent, reconfirmAvalancheEvent } from '../shared/data/avalanche';
import { NotFoundError } from '../shared/helpers';
import ConfirmDialog from '../components/shared/ConfirmDialog';
import Spinner from '../components/shared/spinner.jsx';
import EventForm from '../events/forms';
import eventReducer from '../events/forms/reducer';
import Preview from '../events/Preview';
import { refreshAvalancheAreas, selectAllAvalancheAreas } from '../slices/avalancheAreas';
import {
  refreshAvalancheEvents, removeAvalancheEvent, selectAllAvalancheEvents, selectAvalancheEventById,
  selectAvalancheEventsError, selectAvalancheEventsLoaded, upsertAvalancheEvent,
} from '../slices/avalancheEvents';
import { withTzDates } from '../slices/events';
import { refreshRoutes, selectAllRoutes } from '../slices/routes';
import { refreshServiceAreas, selectAllServiceAreas } from '../slices/serviceAreas';
import AvalancheFilters, { ALL_AREAS, ALL_ROADS } from './AvalancheFilters';
import AvalancheTable from './AvalancheTable';
import { getInitialAvalancheEvent, lengthKm, rowRoute, rowServiceArea, sortRows, toFormEvent } from './helpers';

// External imports
import { Transition } from '@headlessui/react';
import { faTrashCan } from '@fortawesome/pro-regular-svg-icons';

// Styling
import './home.scss';

export function meta() {
  return [
    { title: "RIDE Avalanche" },
  ];
}

export default function Home() {
  /* Setup */
  const navigate = useNavigate();
  const location = useLocation();
  const dispatch = useDispatch();
  // an event to open, from Edit on the Events map
  const openId = location.state?.openId;

  /* Hooks */
  // Context
  const { authContext } = use(AuthContext);
  const { setAlertContext } = use(AlertContext);
  const isApprover = !!authContext.is_approver;

  // Redux
  const events = useSelector(selectAllAvalancheEvents);
  const loaded = useSelector(selectAvalancheEventsLoaded);
  const error = useSelector(selectAvalancheEventsError);
  const allAreas = useSelector(selectAllAvalancheAreas);
  const routes = useSelector(selectAllRoutes);
  const allServiceAreas = useSelector(selectAllServiceAreas);

  // States
  const [ area, setArea ] = useState(() => JSON.parse(localStorage.getItem('avalancheArea')) || ALL_AREAS);
  const [ road, setRoad ] = useState(() => JSON.parse(localStorage.getItem('avalancheRoad')) || ALL_ROADS);
  const [ now, setNow ] = useState(() => new Date());
  // the event being cleared, kept while the dialog closes
  const [ clearing, setClearing ] = useState(null);
  const [ clearOpen, setClearOpen ] = useState(false);

  // The event in the edit form; kept after the form closes, so it holds while the panel leaves
  const [ event, eventDispatch ] = useReducer(eventReducer, 'Incident', getInitialAvalancheEvent);
  const [ formOpen, setFormOpen ] = useState(false);
  // a new form for each event opened, so no field or error carries over
  const [ formKey, setFormKey ] = useState(0);
  // A saved event previewed on its own, once its form has closed (after publishing)
  const [ previewId, setPreviewId ] = useState(null);
  const previewRow = useSelector((state) => selectAvalancheEventById(state, previewId));
  // the last event previewed, kept while the preview leaves
  const [ heldPreview, setHeldPreview ] = useState(null);

  // Refs
  // the open form's event, for requests that finish after it may have changed
  const formEventRef = useRef(null);
  // the row or button that opened the panels, for focus when they close
  const openerRef = useRef(null);
  const [ busyIds, setBusyIds ] = useState([]);

  // Effects
  useEffect(() => {
    if (!authContext?.loginStateKnown) { return; }

    if (!authContext.username) {
      navigate('/');

    // Approvers only
    } else if (!authContext.is_approver) {
      navigate('/events/');
    }
  }, [authContext, navigate]);

  useEffect(() => {
    if (!isApprover) { return; }

    dispatch(refreshAvalancheEvents());
    dispatch(refreshAvalancheAreas());
    dispatch(refreshServiceAreas());
    dispatch(refreshRoutes());

    // polled as the Events map does
    const interval = setInterval(
      () => dispatch(refreshAvalancheEvents()),
      Number(EVENT_POLLING_REFRESH) || 10000,
    );
    return () => clearInterval(interval);
  }, [isApprover, dispatch]);

  useEffect(() => {
    localStorage.setItem('avalancheArea', JSON.stringify(area));
  }, [area]);

  useEffect(() => {
    localStorage.setItem('avalancheRoad', JSON.stringify(road));
  }, [road]);

  useEffect(() => {
    formEventRef.current = formOpen ? event : null;
  }, [formOpen, event]);

  // Overdue turns on without new data
  useEffect(() => {
    const interval = setInterval(() => setNow(new Date()), ONE_MINUTE_MS);
    return () => clearInterval(interval);
  }, []);

  // The preview: the form's event beside it once it has a start, otherwise a saved event on its own
  const savedPreview = useMemo(() => previewRow ? toFormEvent(previewRow) : null, [previewRow]);
  let livePreview = savedPreview;
  if (formOpen) {
    livePreview = (event.showPreview && event.location.start.name) ? event : null;
  }
  if (livePreview && livePreview !== heldPreview) {
    setHeldPreview(livePreview);
  }
  const shownPreview = livePreview || heldPreview;

  // A draft's length runs along its area between the chosen points; a saved event's along its line
  let draftKm;
  if (shownPreview?.showForm && shownPreview.location.avalanche) {
    const { area: areaId, start, end } = shownPreview.location.avalanche;
    draftKm = lengthKm(allAreas.find((candidate) => candidate.id === areaId), start, end) ?? undefined;
  }

  /* Handlers */
  const returnFocus = () => {
    if (openerRef.current?.isConnected) { openerRef.current.focus({ preventScroll: true }); }
  };

  // opener: the row or button to focus when the panel closes
  const openForm = useCallback((value, opener, showPreview = false) => {
    eventDispatch({ type: 'reset form', cancel: true, value, showForm: true, showPreview });
    setFormKey((key) => key + 1);
    setFormOpen(true);
    setPreviewId(null);
    openerRef.current = opener || null;
  }, []);

  const closeForm = ({ refocus = true } = {}) => {
    setFormOpen(false);
    if (refocus) { returnFocus(); }
  };

  // The preview's close button; beside the form it only hides the preview
  const closePreview = () => {
    if (formOpen) {
      eventDispatch({ type: 'set', value: { showPreview: false } });
    } else {
      setPreviewId(null);
      returnFocus();
    }
  };

  // The open row (its form, or its preview on its own)
  const selectedId = formOpen ? event.id : previewId;

  // An area event's row opens it for editing, and closes it when it is open;
  // an open preview follows the row
  const openRow = (row, rowElement) => {
    if (row.id && row.id === selectedId) {
      if (formOpen) { closeForm({ refocus: false }); }
      setPreviewId(null);
      rowElement?.focus({ preventScroll: true });
      return;
    }

    // Added on the map, so edited there; router state, since layout.jsx clears the query string
    if (!row.avalanche) {
      navigate('/events/', { state: { editId: row.id } });
      return;
    }

    openForm(toFormEvent(row), rowElement, !!livePreview);
  };

  const onSaved = (saved, submitLabel) => {
    let message = 'Event updated';
    if (submitLabel === 'Publish') {
      message = 'Event published';
    } else if (submitLabel === 'Reject Clear') {
      message = 'Clearing rejected';
    } else if (event.approved === false) {
      message = 'Event approved and updated';
    }

    closeForm();
    // a new event's preview opens on its own, once its row is in
    if (submitLabel === 'Publish') { setPreviewId(saved.id); }

    // its row, counted as a write so a poll already under way reads the list again
    getAvalancheEvent(saved.id)
      .then((row) => dispatch(upsertAvalancheEvent(row)))
      .catch(() => dispatch(refreshAvalancheEvents()));
    setAlertContext({ type: 'success', message });
  };

  // A row's element in the table, found by its event id
  const rowElement = (id) => [...document.querySelectorAll('.avalanche-rows tr[data-id]')]
    .find((element) => element.dataset.id === id);

  // Where focus goes once a row is cleared: the row after it, or before it at the
  // end, or the first New button when it was the only one
  const neighbourOf = (id) => {
    const row = rowElement(id);
    const neighbour = row?.nextElementSibling || row?.previousElementSibling;
    return neighbour?.matches('tr[data-id]') ? neighbour : document.querySelector('.avalanche-new-btn');
  };

  // Focus left on the cleared row, its closed form or nothing goes to the neighbour
  const focusAfterClear = (id, neighbour, formClosed) => {
    const active = document.activeElement;
    const lost = !active || active === document.body || rowElement(id)?.contains(active) ||
      (formClosed && !!active.closest('.avalanche-form'));
    if (lost && neighbour?.isConnected) { neighbour.focus({ preventScroll: true }); }
  };

  const onCleared = (cleared) => {
    const neighbour = neighbourOf(cleared.id);
    closeForm({ refocus: false });
    dispatch(removeAvalancheEvent(cleared.id));
    focusAfterClear(cleared.id, neighbour, true);
  };

  const setBusy = (id, busy) => {
    setBusyIds((ids) => busy ? [...ids, id] : ids.filter((busyId) => busyId !== id));
  };

  // A reconfirmed event open in the form takes its new version and next update
  const mergeIntoForm = (row) => {
    if (formEventRef.current?.id !== row.id) { return; }

    const { timing, version, last_updated } = withTzDates({ ...row, timing: { ...row.timing } });
    eventDispatch({ type: 'set', value: [{ version, last_updated }, { section: 'timing', nextUpdate: timing.nextUpdate }] });
  };

  const reconfirm = (row) => {
    setBusy(row.id, true);
    reconfirmAvalancheEvent(row.id).then((updated) => {
      dispatch(upsertAvalancheEvent(updated));
      mergeIntoForm(updated);
      setAlertContext({ type: 'success', message: 'Event reconfirmed' });

    }).catch((error) => {
      setAlertContext({ message: error.message });

    }).finally(() => setBusy(row.id, false));
  };

  const askClear = (row) => {
    setClearing(row);
    setClearOpen(true);
  };

  // Also approves a clear a non-approver asked for
  const confirmClear = () => {
    const { id } = clearing;
    setClearOpen(false);
    setBusy(id, true);
    clearEvent(id).then(() => {
      const neighbour = neighbourOf(id);
      const formClosed = formEventRef.current?.id === id;
      if (formClosed) { closeForm({ refocus: false }); }
      setPreviewId((current) => current === id ? null : current);
      dispatch(removeAvalancheEvent(id));
      focusAfterClear(id, neighbour, formClosed);
      setAlertContext({ type: 'success', message: 'Event cleared' });

    }).catch((error) => {
      setAlertContext({ message: error.message });

    }).finally(() => setBusy(id, false));
  };

  // The event sent from Edit on the Events map opens in its panel, read on its own so
  // it needn't wait for the list
  useEffect(() => {
    if (!openId || !isApprover) { return; }

    let current = true;
    getAvalancheEvent(openId).then((row) => {
      if (!current) { return; }
      if (!row.avalanche) {
        setAlertContext({ type: 'info', message: 'This event is no longer in an avalanche area' });
        return;
      }

      dispatch(upsertAvalancheEvent(row));
      // the form's times are dates, as the table's rows are
      openForm(toFormEvent(withTzDates({ ...row, timing: { ...row.timing } })));

    }).catch((error) => {
      if (!current) { return; }

      // the page lists only active events, so one it can't find is no longer active
      if (error instanceof NotFoundError) {
        setAlertContext({ type: 'info', message: 'This event is no longer active' });
      } else {
        setAlertContext({ message: error.message });
      }

    }).finally(() => {
      if (current) { navigate(location.pathname, { replace: true, state: null }); }
    });

    return () => { current = false; };
  }, [openId, isApprover, dispatch, openForm, setAlertContext, navigate, location.pathname]);

  // Escape closes the form, otherwise the preview; keys a field or dialog already took are left alone
  useEffect(() => {
    const keydown = (e) => {
      if (e.key !== 'Escape' || e.defaultPrevented || document.querySelector('dialog[open]')) { return; }

      if (formOpen) {
        closeForm();
      } else if (livePreview) {
        closePreview();
      }
    };

    document.addEventListener('keydown', keydown);
    return () => document.removeEventListener('keydown', keydown);
  });

  /* Helpers */
  // Superusers see every service area's events
  const userAreaIds = new Set(authContext.service_areas || []);
  const inUserAreas = (id) => !!authContext.is_superuser || userAreaIds.has(id);
  const serviceAreas = allServiceAreas.filter((serviceArea) => inUserAreas(serviceArea.id));
  const areas = allAreas.filter((avalancheArea) => inUserAreas(avalancheArea.area));

  const rows = sortRows(events.filter((event) => (
    (area === ALL_AREAS || rowServiceArea(event) === area.id) &&
    (road === ALL_ROADS || rowRoute(event, routes) === road.id)
  )), routes, allAreas);

  /* Rendering */
  // Sub components
  // Until the list first loads: why it couldn't be read, or a spinner
  const notLoaded = error ?
    <p className="avalanche-error" role="alert">{`Couldn't load avalanche events: ${error}. Retrying…`}</p> :
    <Spinner />;

  // Main Component
  return (
    <div className="avalanche-page">
      <div className="avalanche-main">
        <div className="avalanche-card">
          <div className="avalanche-head">
            <h1 className="avalanche-title">Avalanche</h1>

            <AvalancheFilters
              serviceAreas={serviceAreas}
              routes={routes}
              areas={areas}
              events={events}
              area={area}
              road={road}
              onAreaChange={setArea}
              onRoadChange={setRoad} />
          </div>

          {loaded ?
            <AvalancheTable
              rows={rows}
              filtered={area !== ALL_AREAS || road !== ALL_ROADS}
              now={now}
              selectedId={selectedId}
              busyIds={busyIds}
              onNew={(type, button) => openForm(getInitialAvalancheEvent(type), button)}
              onOpen={openRow}
              onReconfirm={reconfirm}
              onClear={askClear} /> :
            notLoaded
          }
        </div>
      </div>

      {/* Over the table at the right; the edit bar spans the preview beside the form */}
      <div className="avalanche-panels panel-pair">
        <Transition show={!!livePreview} afterLeave={() => setHeldPreview(null)}>
          <div className="avalanche-preview panel-pair-preview">
            {shownPreview &&
              <Preview
                event={shownPreview}
                dispatch={closePreview}
                mapRef={{ current: null }}
                hideRestrictions
                lengthKm={draftKm} />
            }
          </div>
        </Transition>

        <Transition show={formOpen}>
          <div className="avalanche-form panel-pair-form">
            <EventForm
              key={formKey}
              event={event}
              eventDispatch={eventDispatch}
              cancel={() => closeForm()}
              setAlertContext={setAlertContext}
              onSaved={onSaved}
              onCleared={onCleared} />
          </div>
        </Transition>
      </div>

      <ConfirmDialog
        open={clearOpen}
        title={`Clear ${clearing?.id}?`}
        confirmLabel="Clear event"
        confirmIcon={faTrashCan}
        danger
        onConfirm={confirmClear}
        onCancel={() => setClearOpen(false)}
      >
        Are you sure you want to clear this event?
      </ConfirmDialog>
    </div>
  );
}
