// React
import { use, useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from 'react';
import { useDispatch, useSelector } from 'react-redux';

// Navigation
import { useLocation, useNavigate } from 'react-router';

// Internal imports
import { AlertContext, AuthContext } from '../contexts';
import { EVENT_POLLING_REFRESH } from '../env.js';
import { clearEvent, getAvalancheEvent, reconfirmAvalancheEvent } from '../shared/data/avalanche';
import { NotFoundError } from '../shared/helpers';
import Button from '../components/shared/Button';
import ConfirmDialog from '../components/shared/ConfirmDialog';
import ListPage, { ListTable } from '../components/shared/ListPage';
import SlidePanel from '../components/shared/SlidePanel';
import EventForm from '../events/forms';
import eventReducer from '../events/forms/reducer';
import Preview from '../events/Preview';
import useComputedText from '../events/useComputedText';
import {
  refreshAvalancheAreas, selectAllAvalancheAreas, selectAvalancheAreasLoaded,
} from '../slices/avalancheAreas';
import {
  refreshAvalancheEvents, removeAvalancheEvent, selectAllAvalancheEvents, selectAvalancheEventById,
  selectAvalancheEventsError, selectAvalancheEventsLoaded, upsertAvalancheEvent,
} from '../slices/avalancheEvents';
import { parseEventTimes } from '../slices/events';
import { selectAllRoutes } from '../slices/routes';
import { selectAllServiceAreas } from '../slices/serviceAreas';
import AvalancheFilters, { ALL_AREAS, ALL_ROADS } from './AvalancheFilters';
import AvalancheRow from './AvalancheRow';
import { getInitialAvalancheEvent, hasEdits, lengthKm, rowRoutes, sortRows, toFormEvent } from './helpers';

// External imports
import { faPlus, faTrashCan } from '@fortawesome/pro-regular-svg-icons';

// Styling
import '../components/shared/PanelPair.scss';
import './home.scss';

export function meta() {
  return [
    { title: "RIDE Avalanche" },
  ];
}

// It can also have got another category, so that it isn't an avalanche event any more
const NOT_LISTED = { type: 'info', message: 'This event is no longer in the list. It may have been cleared.' };

const COLUMNS = [
  { key: 'event', label: 'Active avalanche events', minWidth: 240 },
  { key: 'situation', label: 'Situation and type', width: 344, minWidth: 248 },  // fits in bold too
  { key: 'first', label: 'First reported', width: 216, minWidth: 180 },
  { key: 'last', label: 'Last updated', width: 216, minWidth: 180 },
  { key: 'next', label: 'Next update', width: 216, minWidth: 180 },
  { key: 'actions', hiddenLabel: 'Actions', width: 150, minWidth: 130 },
];

// Under the header row of a table without rows; none while it loads
function getEmptyText(rows, loaded, loadError, filtered) {
  if (!loaded) {
    return loadError ? "Couldn't load avalanche events. Retrying…" : null;
  }
  if (rows.length) { return null; }
  return filtered ? 'No active avalanche events match these filters.' : 'No active avalanche events';
}

// The length of a draft, along its area between the chosen points. Undefined for an event with a
// line of its own, as its length is the one shown everywhere else
function getDraftKm(event, areas) {
  if (!event?.location.avalanche || event.preview || event.geometry) { return undefined; }

  const { area: areaId, start, end } = event.location.avalanche;
  return lengthKm(areas.find((area) => area.id === areaId), start, end) ?? undefined;
}

// What the panels show: the form's event beside it once it has a start, otherwise a saved one on
// its own. covered: whether they lie over the controls at the right of the list, which Tab then
// passes (they can still get the focus back as a panel closes). textFor: the event whose
// description and IVR are asked for, as the form checks their length with the preview closed too
function getPanelView(formOpen, event, savedPreview, areas) {
  if (!formOpen) {
    return { previewed: savedPreview, covered: !!savedPreview, draftKm: undefined, textFor: savedPreview };
  }

  const hasStart = !!event.location.start.name;
  const previewed = event.showPreview && hasStart ? event : null;
  return {
    previewed,
    covered: true,
    // A draft's length runs along its area between the chosen points; a saved event's along its line
    draftKm: getDraftKm(previewed, areas),
    textFor: hasStart ? event : null,
  };
}

// The filters' choices and the rows they leave. Superusers see every service area's events
function getFilterView({ authContext, allServiceAreas, allAreas, events, routes, area, road, loaded }) {
  const inUserAreas = (id) => !!authContext.is_superuser || (authContext.service_areas || []).includes(id);
  const serviceAreas = allServiceAreas.filter((serviceArea) => inUserAreas(serviceArea.id));
  const areas = allAreas.filter((avalancheArea) => inUserAreas(avalancheArea.area));

  // Which roads each service area has areas or events on, as each filter narrows the other
  const links = [
    ...areas.map((avalancheArea) => ({ serviceArea: avalancheArea.area, route: avalancheArea.route })),
    ...events.flatMap((row) => rowRoutes(row, routes).map((route) => ({ serviceArea: row.service_area, route }))),
  ];
  const shownServiceAreas = road === ALL_ROADS ? serviceAreas : serviceAreas.filter((serviceArea) => (
    links.some((link) => link.serviceArea === serviceArea.id && link.route === road.id)
  ));
  const shownRoutes = routes.filter((route) => (
    links.some((link) => link.route === route.id && (area === ALL_AREAS || link.serviceArea === area.id))
  ));

  // A choice that is gone goes back to all, but not before everything it could come from has loaded
  const canCheckFilters = loaded && routes.length > 0 && allServiceAreas.length > 0;
  const isAreaGone = canCheckFilters && area !== ALL_AREAS && !serviceAreas.some(({ id }) => id === area.id);
  const isRoadGone = canCheckFilters && road !== ALL_ROADS && !isAreaGone && !shownRoutes.some(({ id }) => id === road.id);

  const filtered = area !== ALL_AREAS || road !== ALL_ROADS;
  const rows = sortRows(events.filter((row) => (
    (area === ALL_AREAS || row.service_area === area.id) &&
    (road === ALL_ROADS || rowRoutes(row, routes).includes(road.id))
  )), routes, allAreas);

  return { shownServiceAreas, shownRoutes, isAreaGone, isRoadGone, filtered, rows };
}

// The count and the New buttons over the list. Tab passes the buttons while panels cover them
function Toolbar({ count, covered, newButtonRef, onNew }) {
  const tabIndex = covered ? -1 : undefined;

  return <>
    <output>{`${count} active ${count === 1 ? 'event' : 'events'}`}</output>

    <div className="avalanche-new">
      <Button
        variant="secondary"
        icon={faPlus}
        tabIndex={tabIndex}
        buttonRef={newButtonRef}
        onClick={(e) => onNew('Planned event', e.currentTarget)}
      >
        New planned event
      </Button>

      <Button
        variant="secondary"
        icon={faPlus}
        tabIndex={tabIndex}
        onClick={(e) => onNew('Incident', e.currentTarget)}
      >
        New incident
      </Button>
    </div>
  </>;
}

export default function Home() {
  /* Setup */
  const navigate = useNavigate();
  const { pathname, state: routerState } = useLocation();
  const dispatch = useDispatch();
  const openId = routerState?.openId;  // an event to open, from Edit on the Events map

  /* Hooks */
  // Context
  const { authContext } = use(AuthContext);
  const { setAlertContext } = use(AlertContext);
  const isApprover = !!authContext.is_approver;

  // Selectors
  const events = useSelector(selectAllAvalancheEvents);
  const loaded = useSelector(selectAvalancheEventsLoaded);
  const loadError = useSelector(selectAvalancheEventsError);
  const allAreas = useSelector(selectAllAvalancheAreas);
  const areasLoaded = useSelector(selectAvalancheAreasLoaded);
  const routes = useSelector(selectAllRoutes);
  const allServiceAreas = useSelector(selectAllServiceAreas);

  // States
  const [ area, setArea ] = useState(() => JSON.parse(localStorage.getItem('avalancheArea')) || ALL_AREAS);
  const [ road, setRoad ] = useState(() => JSON.parse(localStorage.getItem('avalancheRoad')) || ALL_ROADS);
  const [ busyIds, setBusyIds ] = useState([]);  // with a request running
  const [ clearing, setClearing ] = useState(null);  // the row to confirm clearing
  const [ leaving, setLeaving ] = useState(false);  // asks whether to discard the form's edits

  // The event in the form, and a key that gives each one opened a new form, so that no field
  // or error carries over
  const [ event, eventDispatch ] = useReducer(eventReducer, 'Incident', getInitialAvalancheEvent);
  const [ formOpen, setFormOpen ] = useState(false);
  const [ formKey, setFormKey ] = useState(0);

  // A saved event previewed on its own, once its form has closed
  const [ previewId, setPreviewId ] = useState(null);
  const previewRow = useSelector((state) => selectAvalancheEventById(state, previewId));
  const [ published, setPublished ] = useState(null);  // a new event, until its row is in

  // The open row: its form, or its preview on its own
  const selectedId = formOpen ? event.id : previewId;

  // Refs
  const listRef = useRef();
  const panelsRef = useRef();
  const newButtonRef = useRef();
  const previewRef = useRef();
  const openerRef = useRef(null);  // the row or button that opened the panels, for the focus
  const openRef = useRef({});  // what is open now, for requests answered after it has changed
  const onDialogClosedRef = useRef(null);
  const openedRef = useRef(null);  // the event as it was opened in the form, to tell what was edited
  const leaveRef = useRef(null);  // what to do once the form's edits are discarded
  const focusedIdRef = useRef(null);  // the row that had the focus last
  const shownRef = useRef({ events: [], rows: [] });  // before the latest change

  // Effects
  useEffect(() => {
    if (!authContext?.loginStateKnown) { return; }

    if (!authContext.username) {
      navigate('/', { replace: true });

    // Approvers only
    } else if (!authContext.is_approver) {
      navigate('/events/', { replace: true });
    }
  }, [authContext, navigate]);

  useEffect(() => {
    if (!isApprover) { return; }

    dispatch(refreshAvalancheEvents());
    dispatch(refreshAvalancheAreas());

    // Polled as the Events map does
    const interval = setInterval(
      () => dispatch(refreshAvalancheEvents()),
      Number(EVENT_POLLING_REFRESH) || 10000,
    );
    return () => clearInterval(interval);
  }, [isApprover, dispatch]);

  useEffect(() => {
    localStorage.setItem('avalancheArea', JSON.stringify(area));
    localStorage.setItem('avalancheRoad', JSON.stringify(road));
  }, [area, road]);

  useEffect(() => {
    openRef.current = { id: selectedId, inForm: formOpen };
  }, [selectedId, formOpen]);

  // The preview of a new event, which stays as its form closes, gets the focus the form had
  useEffect(() => {
    if (!previewId) { return; }

    const frame = requestAnimationFrame(() => {
      if (document.activeElement.matches('body, [inert] *')) { previewRef.current?.focus({ preventScroll: true }); }
    });
    return () => cancelAnimationFrame(frame);
  }, [previewId]);

  /* Helpers */
  // A choice that is gone, such as one saved in this browser by another user, goes back to all
  const {
    shownServiceAreas, shownRoutes, isAreaGone, isRoadGone, filtered, rows,
  } = getFilterView({
    authContext, allServiceAreas, allAreas, events, routes, area, road, loaded: loaded && areasLoaded,
  });
  if (isAreaGone) { setArea(ALL_AREAS); }
  if (isRoadGone) { setRoad(ALL_ROADS); }

  // The preview: the form's event beside it once it has a start, otherwise a saved one on its own
  const savedPreview = useMemo(() => {
    if (previewRow) { return toFormEvent(previewRow); }
    return published && published.id === previewId ? published : null;
  }, [previewRow, published, previewId]);
  const { previewed, covered, draftKm, textFor } = getPanelView(formOpen, event, savedPreview, allAreas);

  // Asked for here, as the form checks its length with the preview closed too
  const computed = useComputedText(textFor);

  const getRowElement = (id) => [...(listRef.current?.querySelectorAll('tr[data-id]') || [])]
    .find((element) => element.dataset.id === id);

  // Whether the focus is in a panel that is about to go, or went with what held it
  const isFocusLost = () => {
    const active = document.activeElement;
    return !active || active === document.body || panelsRef.current.contains(active);
  };

  // From a row that goes to the row after it, or before it at the end, or to the first New
  // button when it was the only one
  const focusNear = (id, list) => {
    const index = list.findIndex((row) => row.id === id);
    const near = [...list.slice(index + 1), ...list.slice(0, Math.max(index, 0)).reverse()];
    const next = near.map((row) => getRowElement(row.id)).find(Boolean) || newButtonRef.current;
    next?.focus({ preventScroll: true });
  };

  // An event that someone else cleared leaves the list by itself. Its preview and its Clear
  // dialog close, with a message, and the focus that was in them or in its row goes on as above
  useLayoutEffect(() => {
    const before = shownRef.current;
    const isGone = (id) => before.events.some((row) => row.id === id) && !events.some((row) => row.id === id);
    if (clearing && isGone(clearing.id)) {
      onDialogClosedRef.current = () => { if (isFocusLost()) { focusNear(clearing.id, before.rows); } };
      setClearing(null);
      setAlertContext(NOT_LISTED);

    } else if (!formOpen && isGone(previewId)) {
      if (isFocusLost()) { focusNear(previewId, before.rows); }
      setPreviewId(null);
      setAlertContext(NOT_LISTED);

    } else if (isGone(focusedIdRef.current) && document.activeElement === document.body) {
      focusNear(focusedIdRef.current, before.rows);
    }
  }, [events]);

  // After the effect above, which compares with what was here before
  useLayoutEffect(() => { shownRef.current = { events, rows }; });

  /* Handlers */
  // Back to what opened the panels, or to the event's row when that is gone or was on another
  // page. Without a row, as when a filter hides it, to the first New button
  const returnFocus = () => {
    if (!isFocusLost()) { return; }
    const opener = openerRef.current?.isConnected ? openerRef.current : getRowElement(selectedId);
    (opener || newButtonRef.current)?.focus({ preventScroll: true });
  };

  // opener: the row or button that gets the focus when the panel closes
  const openForm = useCallback((value, opener, showPreview = false) => {
    eventDispatch({ type: 'reset form', cancel: true, value, showForm: true, showPreview });
    setFormKey((key) => key + 1);
    setFormOpen(true);
    setPreviewId(null);
    openedRef.current = value;
    openerRef.current = opener || null;
  }, []);

  const closeForm = () => {
    setFormOpen(false);
    returnFocus();
  };

  // Beside the form it only hides the preview
  const closePreview = () => {
    if (formOpen) {
      eventDispatch({ type: 'set', value: { showPreview: false } });
    } else {
      setPreviewId(null);
      returnFocus();
    }
  };

  // From the preview itself, which goes with the focus: beside the form, that goes to the
  // form's Preview button
  const onPreviewClose = () => {
    closePreview();
    if (formOpen) {
      panelsRef.current.querySelector('.panel-pair-form .ride-panel-actions button')?.focus({ preventScroll: true });
    }
  };

  // The list stays in use beside the form, so what closes or replaces the form from there asks
  // first when it has edits. A saved event's note is only in its text box until it is saved
  const leaveForm = (leave) => {
    const hasNote = () => [...panelsRef.current.querySelectorAll('textarea[name="note"]')]
      .some((box) => box.value !== box.defaultValue);

    if (formOpen && (hasEdits(event, openedRef.current) || hasNote())) {
      leaveRef.current = leave;
      setLeaving(true);
    } else {
      leave();
    }
  };

  // Opens the row's event for editing, or closes it when it is open. An open preview follows
  const openRow = (row, rowElement) => {
    if (row.id === selectedId) {
      setFormOpen(false);
      setPreviewId(null);
      rowElement.focus({ preventScroll: true });
      return;
    }

    // Added on the map, so edited there. In the router's state, as layout.jsx clears the query
    if (!row.avalanche) {
      navigate('/events/', { state: { editId: row.id } });
      return;
    }

    openForm(toFormEvent(row), rowElement, !!previewed);
  };

  // isOpen: whether the form that saved it still is, as another may have been opened meanwhile
  const onSaved = (saved, submitLabel, isOpen) => {
    let message = 'Event updated';
    if (submitLabel === 'Publish') {
      message = 'Event published';
    } else if (submitLabel === 'Reject Clear') {
      message = 'Clearing rejected';
    } else if (event.approved === false) {
      message = 'Event approved and updated';
    }

    // A new event's preview stays, or opens, on its own
    if (isOpen && submitLabel === 'Publish') {
      setFormOpen(false);
      setPublished(parseEventTimes(saved));
      setPreviewId(saved.id);
    } else if (isOpen) {
      closeForm();
    }

    // Counted as a write, so a poll already under way reads the list again
    getAvalancheEvent(saved.id)
      .then((row) => dispatch(upsertAvalancheEvent(row)))
      .catch(() => dispatch(refreshAvalancheEvents()))
      .finally(() => setPublished((current) => current?.id === saved.id ? null : current));
    setAlertContext({ type: 'success', message });
  };

  // A cleared event's row goes, and its panels, with the focus that was in either
  const onCleared = ({ id }) => {
    const wasOpen = openRef.current.id === id;
    const hadFocus = getRowElement(id)?.contains(document.activeElement) ||
      document.activeElement === document.body || (wasOpen && isFocusLost());

    if (hadFocus) { focusNear(id, rows); }

    if (wasOpen) {
      setFormOpen(false);
      setPreviewId(null);
    }
    dispatch(removeAvalancheEvent(id));
  };

  const setBusy = (id, busy) => {
    setBusyIds((ids) => busy ? [...ids, id] : ids.filter((busyId) => busyId !== id));
  };

  const reconfirm = (row) => {
    setBusy(row.id, true);
    reconfirmAvalancheEvent(row.id).then((response) => {
      const { payload: updated } = dispatch(upsertAvalancheEvent(response));  // with its times as dates

      // Open in the form, it takes its new version and next update
      if (openRef.current.inForm && openRef.current.id === updated.id) {
        const { timing, version, last_updated } = updated;
        eventDispatch({
          type: 'set',
          value: [{ version, last_updated }, { section: 'timing', nextUpdate: timing.nextUpdate }],
        });
        const opened = openedRef.current;
        openedRef.current = { ...opened, timing: { ...opened.timing, nextUpdate: timing.nextUpdate } };
      }
      setAlertContext({ type: 'success', message: 'Event reconfirmed' });

    }).catch((error) => {
      if (error instanceof NotFoundError) {
        setAlertContext(NOT_LISTED);
        dispatch(refreshAvalancheEvents());
      } else {
        setAlertContext({ message: error.message });
      }

    }).finally(() => setBusy(row.id, false));
  };

  // Also approves a clear that a non-approver asked for
  const confirmClear = () => {
    const { id } = clearing;
    // The row stays until the dialog is gone, which gives the focus back to its button
    const dialogClosed = new Promise((resolve) => { onDialogClosedRef.current = resolve; });
    setClearing(null);
    setBusy(id, true);

    Promise.all([clearEvent(id), dialogClosed]).then(() => {
      onCleared({ id });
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

      openForm(toFormEvent(dispatch(upsertAvalancheEvent(row)).payload));

    }).catch((error) => {
      if (!current) { return; }

      // The page lists only active events, so one it can't find is no longer active
      if (error instanceof NotFoundError) {
        setAlertContext({ type: 'info', message: 'This event is no longer active' });
      } else {
        setAlertContext({ message: error.message });
      }

    }).finally(() => {
      if (current) { navigate(pathname, { replace: true, state: null }); }
    });

    return () => { current = false; };
  }, [openId, isApprover, dispatch, openForm, setAlertContext, navigate, pathname]);

  // Escape closes the preview, then the form; one that a field, a menu or a dialog uses itself
  // does neither
  useEffect(() => {
    const onKeyDown = (e) => {
      if (e.key !== 'Escape' || e.repeat || e.defaultPrevented || document.querySelector('dialog[open]')) { return; }

      if (previewed) {
        closePreview();
      } else if (formOpen) {
        closeForm();
      }
    };

    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  });

  /* Rendering */
  // Sub-components
  // Empty until the list has loaded, so that the table doesn't move down then
  const toolbar = loaded ?
    <Toolbar
      count={rows.length}
      covered={covered}
      newButtonRef={newButtonRef}
      onNew={(type, opener) => leaveForm(() => openForm(getInitialAvalancheEvent(type), opener))} /> :
    <span />;

  const filters = (
    <AvalancheFilters
      serviceAreas={shownServiceAreas}
      routes={shownRoutes}
      area={area}
      road={road}
      areaCovered={formOpen && !!previewed}
      roadCovered={covered}
      onAreaChange={setArea}
      onRoadChange={setRoad} />
  );

  // Main Component
  return (
    <div className="avalanche-home">
      <div
        className="avalanche-list"
        ref={listRef}
        onFocus={(e) => { focusedIdRef.current = e.target.closest('tr[data-id]')?.dataset.id || null; }}>
        <ListPage title="Avalanche" filters={filters}>
          <ListTable
            label="Active avalanche events"
            columns={COLUMNS}
            bar={(loaded || !loadError) && toolbar}
            loading={!loaded && !loadError}
            empty={getEmptyText(rows, loaded, loadError, filtered)}>
            {rows.map((row) => (
              <AvalancheRow
                key={row.id}
                event={row}
                current={!!row.id && row.id === selectedId}
                busy={busyIds.includes(row.id)}
                covered={covered}
                onOpen={(...args) => leaveForm(() => openRow(...args))}
                onReconfirm={reconfirm}
                onClear={setClearing} />
            ))}
          </ListTable>
        </ListPage>
      </div>

      <div className="panel-pair" ref={panelsRef}>
        <SlidePanel open={!!previewed} className="panel-pair-preview">
          {previewed &&
            <Preview
              key={previewed.id}
              ref={previewRef}
              event={previewed}
              onClose={onPreviewClose}
              computed={computed}
              lengthKm={draftKm} />
          }
        </SlidePanel>

        <SlidePanel open={formOpen} className="panel-pair-form">
          {formOpen &&
            <EventForm
              key={formKey}
              event={event}
              eventDispatch={eventDispatch}
              computed={computed}
              cancel={closeForm}
              setAlertContext={setAlertContext}
              onSaved={onSaved}
              onCleared={onCleared} />
          }
        </SlidePanel>
      </div>

      <ConfirmDialog
        open={!!clearing}
        title={`Clear ${clearing?.id}?`}
        confirmLabel="Clear event"
        confirmIcon={faTrashCan}
        danger
        onConfirm={confirmClear}
        onCancel={() => setClearing(null)}
        onClosed={() => {
          onDialogClosedRef.current?.();
          onDialogClosedRef.current = null;
        }}
      >
        Are you sure you want to clear this event?
      </ConfirmDialog>

      <ConfirmDialog
        open={leaving}
        title="Discard changes?"
        confirmLabel="Discard changes"
        confirmIcon={faTrashCan}
        cancelLabel="Keep editing"
        danger
        onConfirm={() => setLeaving(false)}
        onCancel={() => {
          leaveRef.current = null;
          setLeaving(false);
        }}
        onClosed={() => {
          leaveRef.current?.();
          leaveRef.current = null;
        }}
      >
        The changes in the open form haven’t been saved.
      </ConfirmDialog>
    </div>
  );
}
