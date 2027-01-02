// React
import { useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';

// Navigation
import { useNavigate } from "react-router";

// Internal imports
import { AlertContext, AuthContext } from "../contexts";
import { getChainUps, getChainUpEvents, getInitialChainUp, toggleChainUps, reconfirmChainUps } from "../shared/data/chainups";
import { getServiceAreas } from "../shared/data/organizations";
import { getRoutes } from "../shared/data/segments";
import { transform_road_abbreviations } from "../components/shared/helper";
import DateUserCell from '../components/shared/DateUserCell';
import IconButton from '../components/shared/IconButton';
import ListPage, { ListTable } from '../components/shared/ListPage';
import RIDEDropdown from '../components/shared/dropdown';
import SlidePanel from '../components/shared/SlidePanel';
import Switch from '../components/shared/Switch';
import Preview from "../events/Preview.jsx";

// External imports
import { faArrowsRotate, faEye } from '@fortawesome/pro-regular-svg-icons';

// Styling
import './home.scss';

export function meta() {
  return [
    { title: "RIDE Chain-ups" },
  ];
}

const COLUMNS = [
  { key: 'location', label: 'Chain-up location', minWidth: 310 },
  { key: 'current', label: 'Current chain-up', width: 216, minWidth: 160 },
  { key: 'first', label: 'First reported', width: 216, minWidth: 180 },
  { key: 'last', label: 'Last updated', width: 216, minWidth: 180 },
  { key: 'next', label: 'Next update', width: 216, minWidth: 180 },
  { key: 'actions', hiddenLabel: 'Actions', width: 183, minWidth: 130 },
];

// The latest event of each chain-up
const getEventsByChainup = (events) => Object.fromEntries(
  events.filter((event) => event.chainup).map((event) => [event.chainup, event])
);

export default function Home() {
  /* Setup */
  const navigate = useNavigate();

  /* Hooks */
  const { setAlertContext } = useContext(AlertContext);
  const { authContext } = useContext(AuthContext);

  // Refs
  const previewRef = useRef();
  const previewOpenerRef = useRef();  // gets the focus back when the preview closes
  const listRef = useRef();
  const changedRowRef = useRef();  // the id of the chain-up whose row may have lost the focus

  // Base states
  const [ chainups, setChainups ] = useState();
  const [ loadFailed, setLoadFailed ] = useState(false);
  const [ serviceAreas, setServiceAreas ] = useState([]);
  const [ routes, setRoutes ] = useState([]);

  // Displaying states
  const [ displayedChainups, setDisplayedChainups ] = useState();
  const [ displayedAreas, setDisplayedAreas ] = useState([]);
  const [ displayedRoutes, setDisplayedRoutes ] = useState([]);

  // Selected states
  const [ selectedRoute, setSelectedRoute ] = useState(JSON.parse(localStorage.getItem('chainupsRoute')) || 'All roads');
  const [ selectedArea, setSelectedArea ] = useState(JSON.parse(localStorage.getItem('chainupsArea')) || 'All service areas');
  localStorage.setItem('chainupsRoute', JSON.stringify(selectedRoute));
  localStorage.setItem('chainupsArea', JSON.stringify(selectedArea));

  // Helper states
  const [ chainupsMap, setChainupsMap ] = useState({});

  const [ pendingChainups, setPendingChainups ] = useState([]);  // with a request running

  // Preview state
  const [ previewChainup, setPreviewChainup ] = useState(null);

  // Effects
  useEffect(() => {
    if (!authContext?.loginStateKnown) { return; }

    if (!authContext.username) {
      navigate('/', { replace: true });

    // Redirect to first page if not superuser
    } else if (!authContext.is_superuser) {
      navigate('/events/', { replace: true });
    }
  }, [authContext]);

  const isSuperuser = !!authContext?.is_superuser;
  const loadChainups = () => (
    Promise.all([getChainUps(), getChainUpEvents(), getRoutes()]).then(([chainupData, chainupEventsData, routeData]) => {
      // Build a map of route ID -> index in the routes API response
      const routeIndex = {};
      routeData.forEach((r, i) => { routeIndex[r.id] = i; });

      // Sort by route order, then area, then sorting_order
      const orderedChainups = chainupData.sort((a, b) => {
        const ra = routeIndex[a.route] ?? Infinity;
        const rb = routeIndex[b.route] ?? Infinity;
        if (ra !== rb) return ra - rb;
        if (a.area < b.area) return -1;
        if (a.area > b.area) return 1;
        if (a.sorting_order < b.sorting_order) return -1;
        if (a.sorting_order >= b.sorting_order) return 1;
        return 0;
      });

      setChainups(orderedChainups);
      setDisplayedChainups(orderedChainups);
      setChainupsMap(getEventsByChainup(chainupEventsData));
      setRoutes(routeData);
      setDisplayedRoutes(routeData);
      return orderedChainups;
    })
  );

  useEffect(() => {
    if (!isSuperuser) { return; }

    loadChainups().catch(() => setLoadFailed(true));

    getServiceAreas().then(data => { setServiceAreas(data); setDisplayedAreas(data); });
  }, [isSuperuser]);

  useEffect(() => {
    if (!chainups) { return; }
    let filtered = chainups;

    // Filter chainups by route
    if (selectedRoute !== 'All roads') {
      filtered = chainups.filter(cu => cu.route === selectedRoute.id);
    }

    // Filter chainups by area
    if (selectedArea !== 'All service areas') {
      // Include chainups from the selected area and any of its sub-areas
      const areaIds = new Set([selectedArea.id]);
      serviceAreas.forEach(sa => {
        if (sa.parent === selectedArea.id) {
          areaIds.add(sa.id);
        }
      });
      filtered = filtered.filter(cu => areaIds.has(cu.area));
    }

    setDisplayedChainups(filtered);

    // Filter areas based on selected route
    if (selectedRoute !== 'All roads') {
      setDisplayedAreas(serviceAreas.filter(sa => sa.routes && sa.routes.includes(selectedRoute.id)));
    } else {
      setDisplayedAreas(serviceAreas);
    }

    // Filter routes based on selected area
    if (selectedArea !== 'All service areas') {
      // Collect route IDs from selected area and its sub-areas
      const areaRouteIds = new Set();
      serviceAreas.forEach(sa => {
        if (sa.id === selectedArea.id || sa.parent === selectedArea.id) {
          if (sa.routes) {
            sa.routes.forEach(rid => areaRouteIds.add(rid));
          }
        }
      });
      setDisplayedRoutes(routes.filter(r => areaRouteIds.has(r.id)));
    } else {
      setDisplayedRoutes(routes);
    }

  }, [selectedRoute, selectedArea, chainups, routes, serviceAreas]);

  useEffect(() => {
    if (!previewChainup) { return; }

    const onKeyDown = (e) => {
      // An open menu uses Escape itself
      if (e.key === 'Escape' && !e.defaultPrevented) { closePreview(); }
    };

    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [previewChainup]);

  // What had the focus in a row can go as the list is read again; the row's switch gets it then
  useLayoutEffect(() => {
    const chainupId = changedRowRef.current;
    if (!chainupId) { return; }

    changedRowRef.current = null;
    if (document.activeElement !== document.body) { return; }
    listRef.current.querySelector(`tr[data-id="${chainupId}"] [role="switch"]`)?.focus({ preventScroll: true });
  }, [chainupsMap]);

  /* Handlers */
  const isActive = (cu) => chainupsMap[cu.uuid]?.status === 'Active';

  const openPreview = (cu) => {
    previewOpenerRef.current = document.activeElement;
    setPreviewChainup(cu);
  };

  const closePreview = () => {
    // Leave the focus alone when it's elsewhere on the page
    if (previewRef.current?.contains(document.activeElement)) { previewOpenerRef.current?.focus(); }
    setPreviewChainup(null);
  };

  // Someone else changed the chain-up since the list loaded, so the list is read again
  const reload = (cu) => {
    changedRowRef.current = cu.id;
    return loadChainups().catch(() => {
      setAlertContext({ message: 'Chain-up has changed. Reload the page to see the latest.' });
    });
  };

  // Sends a change to one chain-up, and calls onSaved with the event the server returns, and
  // whether it already was as asked for
  const sendChainup = (cu, request, onSaved) => {
    const chainupPk = cu.uuid;
    setPendingChainups((prev) => [...prev, chainupPk]);

    request().then(({ ok, data }) => {
      const unchanged = ok && data.unchanged?.[0];
      const event = unchanged || (ok && data.data[0]);
      if (ok && !event) {
        setAlertContext({ message: 'Chain-up has changed. Check the latest and try again.' });
        return reload(cu);
      }

      if (!event) {
        const prefix = data.open511 ? 'Sync to Open511 failed: ' : '';
        const messages = data.open511 || [data.detail || 'Could not save chain-up'];
        setAlertContext({ message: `${prefix}${messages.join('\n')}` });
        return;
      }

      setChainupsMap((prev) => ({ ...prev, [chainupPk]: event }));
      onSaved(event, !!unchanged);

      // It was edited since the list loaded, which gave it a new version
      if (event.chainup !== chainupPk) { return reload(cu); }

    }).catch(() => {
      setAlertContext({ message: 'Could not save chain-up' });

    }).finally(() => {
      setPendingChainups((prev) => prev.filter((pk) => pk !== chainupPk));
    });
  };

  const toggle = (cu) => {
    const enable = !isActive(cu);
    sendChainup(cu, () => toggleChainUps([cu.uuid], getInitialChainUp(), enable), (event, unchanged) => {
      const enabled = event.status === 'Active';
      const done = enabled ? 'enabled' : 'disabled';
      setAlertContext(unchanged ?
        { type: 'info', message: `Chain-up was already ${done}` } :
        { type: 'success', message: `Chain-up ${done}` });

      if (enabled) {
        openPreview(cu);
      } else {
        setPreviewChainup((prev) => prev?.id === cu.id ? null : prev);
      }
    });
  };

  const reconfirm = (cu) => {
    sendChainup(cu, () => reconfirmChainUps([cu.uuid]), () => {
      setAlertContext({ type: 'success', message: 'Chain-up reconfirmed' });
    });
  };

  const getDefaultNextUpdate = () => {
    const newDate = new Date();
    newDate.setDate(newDate.getDate() + 1);
    return newDate;
  }

  const toPreviewEvent = (cu) => {
    const chainupPk = cu.uuid;
    const event = chainupsMap[chainupPk];

    return ({
      type: 'CHAIN_UP',
      status: event?.status || 'Active',
      approved: event?.approved ?? true,
      last_inactivated: event?.last_inactivated,
      last_updated: event?.last_updated,
      location: { start: {}, end: {} },
      details: { severity: 'Minor', situation: 0, direction: '' },
      timing: { nextUpdate: event?.timing?.nextUpdate || getDefaultNextUpdate() },
      conditions: [],
      impacts: [],
      restrictions: [],
      delays: { amount: 0 },
      additional: '',
      showForm: false,
      showPreview: true,
      id: event?.id,
      version: event?.version || 0,
      name: transform_road_abbreviations(cu.name),
      chainup: cu
    });
  };

  /* Rendering */
  // The latest version of it, once the list has been read again
  const previewed = previewChainup && (chainups.find((cu) => cu.id === previewChainup.id) || previewChainup);

  // Tab passes what lies under the preview. Not inert, as its buttons get the focus back
  const coveredTabIndex = previewed ? -1 : undefined;

  // Sub-components
  // Empty while the list loads, so that the table doesn't move down once it has
  let countBar = <span />;
  if (displayedChainups) {
    const enabledCount = displayedChainups.filter(isActive).length;
    countBar = `${enabledCount} ${enabledCount === 1 ? 'chain-up' : 'chain-ups'} enabled`;
  }

  const filters = <>
    <RIDEDropdown
      aria-label='Service area'
      items={['All service areas', ...displayedAreas]}
      handler={(area) => setSelectedArea(area)}
      value={selectedArea} />

    <RIDEDropdown
      aria-label='Road'
      tabIndex={coveredTabIndex}
      items={['All roads', ...displayedRoutes]}
      handler={(route) => setSelectedRoute(route)}
      value={selectedRoute} />
  </>;

  const renderRow = (cu) => {
    const event = chainupsMap[cu.uuid];
    const active = isActive(cu);
    const pending = pendingChainups.includes(cu.uuid);
    const name = transform_road_abbreviations(cu.name);

    return (
      <tr key={cu.id} data-id={cu.id}>
        <td>
          {/* The name is not the switch's <label>: a stray click on it would change the chain-up */}
          <div className={'ride-list-name chainup-name'}>
            <Switch
              aria-label={name}
              checked={active}
              pending={pending}
              onChange={() => toggle(cu)} />

            <span>{name}</span>
          </div>
        </td>

        <td>{active && 'Chain-up in effect'}</td>
        <td>{active && <DateUserCell date={event.first_reported?.date} user={event.first_reported?.user} />}</td>
        <td><DateUserCell date={event?.last_updated} user={event?.user} /></td>
        <td>{active && <DateUserCell date={event.timing?.nextUpdate} due />}</td>

        <td className={'chainup-actions-cell'}>
          <div className={'chainup-actions'}>
            <IconButton
              variant="flyout"
              icon={faEye}
              label={`Preview chain-up: ${name}`}
              tooltip="Preview chain-up"
              tabIndex={coveredTabIndex}
              onClick={() => {
                openPreview(cu);
                // after the panel is on the page
                requestAnimationFrame(() => previewRef.current?.focus());
              }} />

            {active &&
              <IconButton
                variant="flyout"
                icon={faArrowsRotate}
                label={`Reconfirm chain-up: ${name}`}
                tooltip="Reconfirm chain-up"
                tabIndex={coveredTabIndex}
                disabled={pending}
                onClick={() => reconfirm(cu)} />
            }
          </div>
        </td>
      </tr>
    );
  };

  let emptyText = null;
  if (loadFailed) {
    emptyText = 'Chain-ups could not be loaded. Reload the page to try again.';
  } else if (displayedChainups?.length === 0) {
    emptyText = 'No chain-up locations found using current filters.';
  }

  // Main Component
  return (
    <div className='chainups-home'>
      <div className={'chainups-list'} ref={listRef}>
        <ListPage title="Chain-ups" filters={filters}>
          <ListTable
            label="Chain-ups"
            columns={COLUMNS}
            bar={!loadFailed && countBar}
            loading={!displayedChainups && !loadFailed}
            empty={emptyText}>
            {displayedChainups?.map(renderRow)}
          </ListTable>
        </ListPage>
      </div>

      <SlidePanel open={!!previewed} className={'preview-panel'} ref={previewRef} tabIndex={-1}>
        {previewed &&
          <Preview
            key={previewed.id}
            event={toPreviewEvent(previewed)}
            onClose={closePreview}
          />
        }
      </SlidePanel>
    </div>
  );
}
