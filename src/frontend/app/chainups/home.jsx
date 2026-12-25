// React
import React, { useContext, useEffect, useRef, useState } from 'react';

// Navigation
import { useNavigate } from "react-router";

// Internal imports
import { AlertContext, AuthContext } from "../contexts";
import { getChainUps, getChainUpEvents, getInitialChainUp, toggleChainUps, reconfirmChainUps } from "../shared/data/chainups";
import { getServiceAreas } from "../shared/data/organizations";
import { getRoutes } from "../shared/data/segments";
import { transform_road_abbreviations } from "../components/shared/helper";
import RIDEDropdown from '../components/shared/dropdown';
import Spinner from "../components/shared/spinner.jsx";
import Preview from "../events/Preview.jsx";

// External imports
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faClock, faCalendar, faUser, faCheck, faToggleOn, faToggleOff, faEye } from '@fortawesome/pro-regular-svg-icons';

import { TZ_SWITCH } from '../shared';

// Styling
import './home.scss';

export function meta() {
  return [
    { title: "RIDE Chain-Ups" },
  ];
}

export default function Home() {
  /* Setup */
  const navigate = useNavigate();

  /* Hooks */
  const { setAlertContext } = useContext(AlertContext);
  const { authContext } = useContext(AuthContext);

  // Base states
  const [ chainups, setChainups ] = useState();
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
  const savingRef = useRef(new Set());  // chain-ups being toggled or reconfirmed

  // Preview state
  const [ previewChainup, setPreviewChainup ] = useState(null);

  // Effects
  useEffect(() => {
    if (!authContext?.loginStateKnown) { return; }

    if (!authContext.username) {
      navigate('/');

    // Redirect to first page if not superuser
    } else if (!authContext.is_superuser) {
      navigate('/events/');
    }
  }, [authContext]);

  useEffect(() => {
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

      const eventsByChainup = {};
      chainupEventsData.forEach((event) => {
        const chainupPk = event.chainup;
        if (chainupPk) {
          eventsByChainup[chainupPk] = event;
        }
      });

      setChainups(orderedChainups);
      setDisplayedChainups(orderedChainups);
      setChainupsMap(eventsByChainup);
      setRoutes(routeData);
      setDisplayedRoutes(routeData);
    });

    getServiceAreas().then(data => { setServiceAreas(data); setDisplayedAreas(data); });
  }, []);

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

  /* Handlers */
  const updateChainups = (response, message) => {
    if (!response.ok) {
      const prefix = response.data?.open511 ? 'Sync to Open511 failed: ' : '';
      const messages = response.data?.open511 || [response.data?.detail || 'Could not save chain-up'];
      setAlertContext({ message: prefix + messages.join('\n') });
      return;
    }

    if (response.data?.status === 202) {
      setChainupsMap((current) => {
        const newChainupsMap = { ...current };
        response.data.data.forEach(event => {
          const chainupPk = event.chainup;
          if (chainupPk) {
            newChainupsMap[chainupPk] = event;
          }
        });
        return newChainupsMap;
      });

      setAlertContext({ message });
    }
  };

  // Send nothing while a request for the chain-up is in progress
  const saveOnce = (chainupUuid, request, message) => {
    if (savingRef.current.has(chainupUuid)) {
      setAlertContext({ message: 'Still saving the last change, try again in a moment' });
      return;
    }

    savingRef.current.add(chainupUuid);
    request()
      .then((response) => updateChainups(response, message))
      .finally(() => savingRef.current.delete(chainupUuid));
  };

  const toggle = (chainupUuid, currentActive) => {
    saveOnce(
      chainupUuid,
      () => toggleChainUps([chainupUuid], getInitialChainUp(), !currentActive),
      currentActive ? 'Chain-up disabled' : 'Chain-up enabled'
    );
  };

  const reconfirm = (chainupUuid) => {
    saveOnce(chainupUuid, () => reconfirmChainUps([chainupUuid]), 'Chain-up reconfirmed');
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
      status: 'Active',
      approved: true,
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
      id: event ? event.id : 'DBC-000000',
      version: event?.version || 0,
      name: transform_road_abbreviations(cu.name),
      chainup: cu
    });
  };

  const previewDispatch = (action) => {
    if (action.type === 'set' || action.type === 'reset form') {
      setPreviewChainup(null);
    }
  };

  /* Rendering */
  const FormattedDt = ({date, user, showExpiredWarning}) => {
    if (!date) return null;
    if (!user && !showExpiredWarning) return null;

    const dateObj = new Date(date);

    const dateFormatted = dateObj.toLocaleDateString('en-CA', {
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      year: 'numeric'
    });

    const abbrev = dateObj >= TZ_SWITCH ? 'PCT': 'PDT';

    const timeFormatted = dateObj.toLocaleTimeString('en-CA', {
      hour: 'numeric',
      minute: '2-digit',
      hour12: true,
      timeZone: 'America/Vancouver',
      timeZoneName: 'short'
    }).replace(/[CMP][DS]T/, abbrev);

    const expired = !user && new Date() > dateObj;

    return (
      <div className={`formatted-dt ${(expired && showExpiredWarning)? 'expired' : ''}`}>
        <div className={'dt-row'}>
          <FontAwesomeIcon icon={faClock} aria-hidden="true" />
          {timeFormatted}
        </div>

        <div className={'dt-row'}>
          <FontAwesomeIcon icon={faCalendar} aria-hidden="true" />
          {dateFormatted}
        </div>

        {user &&
          <div className={'dt-row'}>
            <FontAwesomeIcon icon={faUser} aria-hidden="true" />
            {user.first_name}
          </div>
        }
      </div>
    );
  };

  const columns = [
    'Chain-up Location',
    'Current chain-up',
    'First reported',
    'Last updated',
    'Next update',
  ];

  return (
    <div className='chainups-home'>
      <div className={'toolbar'}>
        <div className={'left'}>
          <span>Filter</span>

          <RIDEDropdown
            label={''}
            extraClasses={'extra-margin-right fixed-width'}
            items={['All service areas', ...displayedAreas]}
            handler={(area) => setSelectedArea(area)}
            value={selectedArea} />

          <RIDEDropdown
            label={''}
            extraClasses={'extra-margin-right'}
            items={['All roads', ...displayedRoutes]}
            handler={(route) => setSelectedRoute(route)}
            value={selectedRoute} />
        </div>
      </div>

      {displayedChainups &&
        <div className={'chainups-table'}>
          {/* Header row */}
          <div className='header-row'>
            {columns.map((col, index) => (
              <div key={index} className='header'>
                {col}
              </div>
            ))}
          </div>

          <div className={'chainups-rows'}>
            {!!displayedChainups.length && displayedChainups.map((cu) => {
              const chainupPk = cu.uuid;
              const event = chainupsMap[chainupPk];
              const active = event?.status === 'Active';

              return (
              <div key={cu.uuid} className='chainup-row'>
                <div className={'chainup-cell main-cell'}>
                  <div className={'name'}>{transform_road_abbreviations(cu.name)}</div>
                    <div className={'action-row'}>
                      <div className={'action'} onClick={() => toggle(chainupPk, active)}>
                        <FontAwesomeIcon icon={active ? faToggleOn : faToggleOff} aria-hidden="true" />
                        {`${active ? 'Disable' : 'Enable'} chain-up`}
                      </div>

                      <div className={'action'} onClick={() => setPreviewChainup(cu)}>
                        <FontAwesomeIcon icon={faEye} aria-hidden="true" />
                        Preview
                      </div>

                      {active &&
                        <div className={'action'} onClick={() => reconfirm(chainupPk)}>
                          <FontAwesomeIcon icon={faCheck} aria-hidden="true" />
                          Reconfirm
                        </div>
                      }
                    </div>
                </div>
                <div className={'chainup-cell'}>{active ? 'Chain-up in effect' : ''}</div>
                <div className={'chainup-cell'}>
                  {event?.first_reported?.date && <FormattedDt date={event.first_reported.date} user={event.first_reported.user} />}
                </div>
                <div className={'chainup-cell'}>{event && <FormattedDt date={event.last_updated} user={event.user} />}</div>
                <div className={'chainup-cell'}>{active && <FormattedDt date={event?.timing?.nextUpdate} showExpiredWarning={true} />}</div>
              </div>
            )})}

            {!displayedChainups.length &&
              <div className='empty-search'>No chain-up locations found using current filters.</div>
            }
          </div>
        </div>
      }

      {!displayedChainups &&
        <Spinner />
      }

      {previewChainup && (
        <>
          <div className={'preview-backdrop'} onClick={() => setPreviewChainup(null)} />
          <div className={'preview-panel'}>
            <Preview
              event={toPreviewEvent(previewChainup)}
              dispatch={previewDispatch}
              mapRef={{current: null}}
            />
          </div>
        </>
      )}
    </div>
  );
}
