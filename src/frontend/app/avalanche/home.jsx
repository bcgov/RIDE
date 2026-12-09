// React
import { use, useEffect, useState } from 'react';
import { useDispatch, useSelector } from 'react-redux';

// Navigation
import { useNavigate } from 'react-router';

// Internal imports
import { AlertContext, AuthContext } from '../contexts';
import { EVENT_POLLING_REFRESH } from '../env.js';
import { ONE_MINUTE_MS } from '../shared';
import { clearEvent, reconfirmAvalancheEvent } from '../shared/data/avalanche';
import ConfirmDialog from '../components/shared/ConfirmDialog';
import Spinner from '../components/shared/spinner.jsx';
import { refreshAvalancheAreas, selectAllAvalancheAreas } from '../slices/avalancheAreas';
import {
  refreshAvalancheEvents, removeAvalancheEvent, selectAllAvalancheEvents, selectAvalancheEventsError,
  selectAvalancheEventsLoaded, upsertAvalancheEvent,
} from '../slices/avalancheEvents';
import { refreshRoutes, selectAllRoutes } from '../slices/routes';
import { refreshServiceAreas, selectAllServiceAreas } from '../slices/serviceAreas';
import AvalancheFilters, { ALL_AREAS, ALL_ROADS } from './AvalancheFilters';
import AvalancheTable from './AvalancheTable';
import { rowRoute, rowServiceArea, sortRows } from './helpers';

// External imports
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
  const dispatch = useDispatch();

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

  // Overdue turns on without new data
  useEffect(() => {
    const interval = setInterval(() => setNow(new Date()), ONE_MINUTE_MS);
    return () => clearInterval(interval);
  }, []);

  /* Handlers */
  const setBusy = (id, busy) => {
    setBusyIds((ids) => busy ? [...ids, id] : ids.filter((busyId) => busyId !== id));
  };

  const reconfirm = (event) => {
    setBusy(event.id, true);
    reconfirmAvalancheEvent(event.id).then((row) => {
      dispatch(upsertAvalancheEvent(row));
      setAlertContext({ type: 'success', message: 'Event reconfirmed' });

    }).catch((error) => {
      setAlertContext({ message: error.message });

    }).finally(() => setBusy(event.id, false));
  };

  const askClear = (event) => {
    setClearing(event);
    setClearOpen(true);
  };

  // Also approves a clear a non-approver asked for
  const confirmClear = () => {
    const { id } = clearing;
    setClearOpen(false);
    setBusy(id, true);
    clearEvent(id).then(() => {
      dispatch(removeAvalancheEvent(id));
      setAlertContext({ type: 'success', message: 'Event cleared' });

    }).catch((error) => {
      setAlertContext({ message: error.message });

    }).finally(() => setBusy(id, false));
  };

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
  // Main Component
  return (
    <div className="avalanche-page">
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
            busyIds={busyIds}
            onReconfirm={reconfirm}
            onClear={askClear} /> :
          (error ? <p className="avalanche-error" role="alert">{`Couldn't load avalanche events: ${error}. Retrying…`}</p> : <Spinner />)
        }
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
