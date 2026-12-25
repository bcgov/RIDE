// React
import { useContext, useEffect, useReducer, useRef, useState } from 'react';

// Navigation
import { useNavigate } from "react-router";

// Internal imports
import { AlertContext, AuthContext } from "../contexts";
import { clearRcs, confirmRcs, getRcs } from "../shared/data/roadConditions";
import { getServiceAreas } from "../shared/data/organizations";
import { getSegments, getRoutes } from "../shared/data/segments";
import { RoadConditions } from "../events/references";
import { getInitialEvent } from '../events/forms';
import eventReducer from "../events/forms/reducer";
import Preview from "../events/Preview.jsx";
import RIDEDropdown from '../components/shared/dropdown';
import Spinner from '../components/shared/spinner.jsx';
import { transform_road_abbreviations } from '../components/shared/helper';

// External imports
import { Checkbox } from "@headlessui/react";
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faClock, faCalendar, faUser, faTrashCan, faCheck, faCheckCircle, faXmark} from '@fortawesome/pro-regular-svg-icons';

// Styling
import './home.scss';
import '../components/shared/checkbox.scss'
import RIDECheckBoxes from "../components/shared/checkboxes.jsx";
import RcsForm, { getInitialRc } from "./forms.jsx";
import { TZ_SWITCH } from '../shared';

export function meta() {
  return [
    { title: "RIDE Road Conditions" },
  ];
}

export default function Home() {
  /* Setup */
  // Navigation
  const navigate = useNavigate();

  /* Hooks */
  // Context
  const { setAlertContext } = useContext(AlertContext);
  const { authContext } = useContext(AuthContext);

  // Base States
  const [ segments, setSegments ] = useState();
  const [ serviceAreas, setServiceAreas ] = useState([]);
  const [ routes, setRoutes ] = useState([]);

  // Displaying States
  const [ displayedSegments, setDisplayedSegments ] = useState([]);
  const [ displayedAreas, setDisplayedAreas ] = useState([]);
  const [ displayedRoutes, setDisplayedRoutes ] = useState([]);

  // Selected States
  const [ selectedRoute, setSelectedRoute ] = useState(JSON.parse(localStorage.getItem('segmentsRoute')) || 'All roads');
  const [ selectedArea, setSelectedArea ] = useState(JSON.parse(localStorage.getItem('segmentsArea')) || 'All service areas');
  localStorage.setItem('segmentsRoute', JSON.stringify(selectedRoute));
  localStorage.setItem('segmentsArea', JSON.stringify(selectedArea));

  // Helper States
  const [ rcsMap, setRcsMap ] = useState({});
  const savingRef = useRef(new Set());  // segments being cleared or reconfirmed

  // Selection states
  const [ checkedSegs, setCheckedSegs ] = useState([]);
  const [ showBulkBtns, setShowBulkBtns ] = useState(false);
  const [ checkedConditions, setCheckedConditions ] = useState([]);

  // Conditional states
  const [ showEventPanel, setShowEventPanel ] = useState(false);

  const roadConditionLabelToId = RoadConditions.reduce((acc, condition) => {
    acc[condition.label] = condition.id;
    return acc;
  }, {});

  const normalizeConditionId = (condition) => {
    if (typeof condition === 'number') {
      return RoadConditions.some(rc => rc.id === condition) ? condition : null;
    }

    if (typeof condition === 'string') {
      return roadConditionLabelToId[condition] ?? null;
    }

    if (condition && typeof condition === 'object') {
      if (typeof condition.id === 'number' && RoadConditions.some(rc => rc.id === condition.id)) {
        return condition.id;
      }
      if (typeof condition.label === 'string') {
        return roadConditionLabelToId[condition.label] ?? null;
      }
    }

    return null;
  };

  const initialEvent = getInitialEvent();
  initialEvent.type = 'ROAD_CONDITION';
  const [ event, dispatch ] = useReducer(eventReducer, initialEvent);
  const [ computed, setComputed ] = useState(null);

  // Effects
  useEffect(() => {
    if (!authContext?.loginStateKnown) { return; }

    // Redirect to homepage if not logged in
    if (!authContext.username) {
      navigate('/');

    // DBC22-8073: road conditions are served only to users in an organization
    } else if (!authContext.is_verified) {
      navigate('/events/');
    }
  }, [authContext, navigate]);

  const isVerified = !!authContext?.is_verified;
  useEffect(() => {
    if (!isVerified) { return; }

    Promise.all([getSegments(), getRoutes()]).then(([segData, routeData]) => {
      // Build a map of route ID -> index in the routes API response
      const routeIndex = {};
      routeData.forEach((r, i) => { routeIndex[r.id] = i; });

      const transformedSegs = segData.map(seg => ({
        ...seg,
        name: transform_road_abbreviations(seg.name),
        description: transform_road_abbreviations(seg.description),
      }));

      // Sort by route order, then area, then sorting_order
      const orderedSegs = transformedSegs.sort((a, b) => {
        const ra = routeIndex[a.route] ?? Infinity;
        const rb = routeIndex[b.route] ?? Infinity;
        if (ra !== rb) return ra - rb;
        if (a.area < b.area) return -1;
        if (a.area > b.area) return 1;
        if (a.sorting_order < b.sorting_order) return -1;
        if (a.sorting_order >= b.sorting_order) return 1;
        return 0;
      });

      setSegments(orderedSegs);
      setDisplayedSegments(orderedSegs);
      setRoutes(routeData);
      setDisplayedRoutes(routeData);
    });

    getServiceAreas().then(data => { setServiceAreas(data); setDisplayedAreas(data); });
    getRcs().then(data => {
      const newRcsMap = {};
      data.forEach(rc => {
        newRcsMap[rc.segment] = rc;
      });

      setRcsMap(newRcsMap);
    });
  }, [isVerified]);

  useEffect(() => {
    let filteredSegs = segments;

    // Filter segments by route
    if (segments && selectedRoute !== 'All roads') {
      filteredSegs = segments.filter(seg => seg.route === selectedRoute.id);
    }

    // Filter chainups by area
    if (filteredSegs && selectedArea !== 'All service areas') {
      // Include chainups from the selected area and any of its sub-areas
      const areaIds = new Set([selectedArea.id]);
      serviceAreas.forEach(sa => {
        if (sa.parent === selectedArea.id) {
          areaIds.add(sa.id);
        }
      });
      filteredSegs = filteredSegs.filter(seg => areaIds.has(seg.area));
    }

    setDisplayedSegments(filteredSegs);

    // Filter areas based on selected route
    if (selectedRoute !== 'All roads') {
      setDisplayedAreas(serviceAreas.filter(sa => sa.routes && sa.routes.includes(selectedRoute.id)));
    } else {
      setDisplayedAreas(serviceAreas);
    }

    // Filter routes based on selected area
    if (selectedArea !== 'All service areas') {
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
  }, [selectedRoute, selectedArea, segments]);

  useEffect(() => {
    if (!checkedSegs.length) {
      setCheckedConditions([]);
      return;
    }

    const selectedConditionSets = checkedSegs.map(segUuid => {
      const segmentRcs = rcsMap[segUuid];

      if (!segmentRcs || segmentRcs.status !== 'Active' || !Array.isArray(segmentRcs.conditions)) {
        return new Set();
      }

      const conditionIds = segmentRcs.conditions
        .map(normalizeConditionId)
        .filter(conditionId => conditionId !== null);

      return new Set(conditionIds);
    });

    if (selectedConditionSets.length === 1) {
      setCheckedConditions(Array.from(selectedConditionSets[0]));
      return;
    }

    const commonConditionIds = Array.from(selectedConditionSets[0]).filter(conditionId =>
      selectedConditionSets.every(conditionSet => conditionSet.has(conditionId))
    );

    setCheckedConditions(commonConditionIds);
  }, [checkedSegs, rcsMap]);

  /* Handlers */
  // Send nothing while a request for any of the segments is in progress
  const saveOnce = (segPks, handler) => {
    if (segPks.some((pk) => savingRef.current.has(pk))) {
      setAlertContext({ message: 'Still saving the last change, try again in a moment' });
      return;
    }

    segPks.forEach((pk) => savingRef.current.add(pk));
    handler(segPks).finally(() => segPks.forEach((pk) => savingRef.current.delete(pk)));
  }

  const clearConditions = (segPks) => {
    const payload = segPks.map(pk => rcsMap[pk]?.uuid).filter(Boolean);
    return clearRcs(payload).then((response) => {
      if (response.status === 202) {
        // Update road conditions map
        setRcsMap((current) => ({
          ...current,
          ...Object.fromEntries(response.data.map((rc) => [rc.segment, rc]))
        }));

        // Send alert
        setAlertContext({
          message: payload.length === 1 ?
            `Segment road conditions cleared` :
            `Road conditions cleared for ${payload.length} segments`
        });

        // Reset checked segments if bulk action
        if (segPks.length > 1) {
          setCheckedSegs([]);
        }
      }
    }).catch((error) => {
      console.error(error);
      setAlertContext({ message: 'Could not clear road conditions. Please try again.' });
    });
  }

  const reconfirmConditions = (segPks) => {
    const payload = segPks.map(pk => rcsMap[pk]?.uuid).filter(Boolean);
    return confirmRcs(payload).then((response) => {
      if (response.status === 202) {
        // Update road conditions map
        setRcsMap((current) => ({
          ...current,
          ...Object.fromEntries(response.data.map((rc) => [rc.segment, rc]))
        }));

        // Send alert
        setAlertContext({
          message: payload.length === 1 ?
            `Segment road conditions reconfirmed` :
            `Road conditions reconfirmed for ${payload.length} segments`
        });

        // Reset checked segments if bulk action
        if (segPks.length > 1) {
          setCheckedSegs([]);
        }
      }
    }).catch((error) => {
      console.error(error);
      setAlertContext({ message: 'Could not reconfirm road conditions. Please try again.' });
    });
  }

  const showSaved = (rcs) => {
    // Update road conditions map
    const newRcsMap = {...rcsMap};
    rcs.forEach(rc => {
      newRcsMap[rc.segment] = rc;
    });
    setRcsMap(newRcsMap);
  }

  const bulkUpdateCallback = (response) => {
    showSaved(response.data);

    // Send alert
    const message = checkedSegs.length === 1
      ? `Road conditions updated for 1 segment`
      : `Road conditions updated for ${checkedSegs.length} segments`;
    setAlertContext({ message });

    // Reset checked segments, conditions, form
    setCheckedSegs([]);
    setCheckedConditions([]);
    dispatch({ type: 'reset form', cancel: true });
    setShowEventPanel(false);
  }

  /* Rendering */
  // Sub-components
  const MainSegmentCell = ({ seg, event }) => {
    return (
      <div className={'segment-cell main-cell'}>
        <div className={'title-row'}>
          <Checkbox
            className="checkbox-container"
            checked={checkedSegs.includes(seg.uuid)}
            onChange={(checked) => {
              let newChecked = [...checkedSegs];

              if (checked) {
                newChecked.push(seg.uuid);

              } else {
                newChecked = newChecked.filter((id) => id !== seg.uuid);
              }

              setCheckedSegs(newChecked);

              const hasCheckedRcs = newChecked.length > 0 &&
                newChecked.some(segUuid => rcsMap[segUuid] && rcsMap[segUuid].status === 'Active');
              setShowBulkBtns(hasCheckedRcs);
            }}>
            <div className={'checkbox'}>
              {checkedSegs.includes(seg.uuid) && (
                <FontAwesomeIcon icon={faCheck} aria-hidden="true" />
              )}
            </div>
            <div className={'checkbox-label'}>{seg.name}</div>
          </Checkbox>
        </div>

        {event && event.status === 'Active' &&
          <div className={'action-row'}>
            <button type="button" className={'action'} onClick={() => saveOnce([seg.uuid], clearConditions)}>
              <FontAwesomeIcon icon={faTrashCan} aria-hidden="true" />
              Clear conditions
            </button>
            <button type="button" className={'action'} onClick={() => saveOnce([seg.uuid], reconfirmConditions)}>
              <FontAwesomeIcon icon={faCheck} aria-hidden="true" />
              Reconfirm conditions
            </button>
          </div>
        }
      </div>
    )
  }

  const FormattedDt = ({date, user}) => {
    const dateObj = new Date(date);

    // Day, Month Day, Year
    const dateFormatted = dateObj.toLocaleDateString('en-CA', {
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      year: 'numeric'
    }); // e.g., "Tue, Jan 6, 2026"

    const abbrev = dateObj >= TZ_SWITCH ? 'PCT': 'PDT';

    // Hour:Minute am/pm TZ
    const timeFormatted = dateObj.toLocaleTimeString('en-CA', {
      hour: 'numeric',
      minute: '2-digit',
      hour12: true,
      timeZone: 'America/Vancouver',
      timeZoneName: 'short'
    }).replace(/[CMP][DS]T/, abbrev); // e.g., "4:28 pm PST"

    const expired = !user && new Date() > dateObj;

    return (
      <div className={`formatted-dt ${expired ? 'expired' : ''}`}>
        <div className={'dt-row'}>
          <FontAwesomeIcon icon={faClock} aria-hidden="true" className="" />
          {timeFormatted}
        </div>

        <div className={'dt-row'}>
          <FontAwesomeIcon icon={faCalendar} aria-hidden="true" className="" />
          {dateFormatted}
        </div>

        {user ?
          <div className={'dt-row'}>
            <FontAwesomeIcon icon={faUser} aria-hidden="true" className="" />
            {user.first_name}
          </div> : <div className={'dt-row'} />
        }
      </div>
    )
  };

  const conditionsPanel = (
    <div className={'conditions-panel'}>
      <div className={'header-bar'}>
        <div className={'label'}>Update conditions</div>
        <div className={'unselect-btn'} onClick={() => setCheckedConditions([])}>Unselect all</div>
      </div>

      <RIDECheckBoxes
        label={''}
        itemsList={RoadConditions.map((condition) => { return { id: condition.id, name: condition.label }; })}
        extraClasses={''}
        itemsState={checkedConditions}
        setItemsState={setCheckedConditions} />

      <div className={'footer-bar'}>
        <div
          className={`apply-btn ${checkedConditions.length === 0 ? 'disabled' : ''}`}
          onClick={() => {
            if (checkedConditions.length > 0) {
              // Initialize event with selected conditions
              const initialEvent = getInitialRc();

              // Convert selected condition IDs to condition objects with id and label
              const conditions = checkedConditions.map(conditionId => {
                const condition = RoadConditions.find(c => c.id === conditionId);
                return condition ? { id: condition.id, label: condition.label } : null;
              }).filter(Boolean);

              initialEvent.conditions = conditions;

              dispatch({ type: 'reset form', value: initialEvent, showPreview: true, showForm: true });
              setShowEventPanel(true);
            }
          }}>
          <FontAwesomeIcon icon={faCheckCircle} aria-hidden={'true'} />
          Apply to {checkedSegs.length} {checkedSegs.length > 1 ? 'segments' : 'segment'}
        </div>

        <div className={'cancel-btn'} onClick={() => setCheckedSegs([])}>
          <FontAwesomeIcon icon={faXmark} aria-hidden={'true'} />
          Cancel
        </div>
      </div>
    </div>
  );

  // Main Component
  const columns = [
    'Segments',
    'Current conditions',
    'Reference',
    'First reported',
    'Last updated',
    'Next update'
  ]

  return (
    <div className='segments-home'>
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

        <div className={'right'}>
        </div>
      </div>

      {checkedSegs.length > 0 &&
        conditionsPanel
      }

      {checkedSegs.length > 0 && displayedSegments &&
        <div className={'select-bar'}>
          <div className={'count'}>{checkedSegs.length} selected</div>

          {showBulkBtns &&
            <>
              <button type="button" className={'select-btn'} onClick={() => saveOnce(checkedSegs, clearConditions)}>Clear selected</button>
              <button type="button" className={'select-btn'} onClick={() => saveOnce(checkedSegs, reconfirmConditions)}>Reconfirm selected</button>
            </>
          }
        </div>
      }

      {checkedSegs && checkedSegs.length === 0 &&
        <div className={'select-bar no-select'}>
          No segments selected
        </div>
      }

      {showEventPanel && (
        <>
          <div className={'event-panel-backdrop'} />

          <div className={'event-side-panel'}>
            <div className={'panel-content'}>
              {event.showPreview &&
                <div className={'panel-preview'}>
                  <Preview
                    event={event}
                    dispatch={dispatch}
                    mapRef={{current: null}}
                    onComputed={setComputed}
                    segments={segments.filter((seg) => checkedSegs.includes(seg.uuid))}
                  />
                </div>
              }

              <div className={'panel-form'}>
                <RcsForm
                  segPks={checkedSegs}
                  preview={() => dispatch({ type: 'set', value: { showPreview: !event.showPreview } })}
                  cancel={() => {
                    dispatch({ type: 'reset form', cancel: true });
                    setShowEventPanel(false);
                  }}
                  event={event}
                  dispatch={dispatch}
                  computed={computed}
                  callback={bulkUpdateCallback}
                  showSaved={showSaved}
                  setAlertContext={setAlertContext} />
              </div>
            </div>
          </div>
        </>
      )}

      {displayedSegments ?
        <div className={'segments-table'}>
          {/* Header row */}
          <div className='header-row'>
            {columns.map((row, index) => (
              <div key={index} className='header'>
                {row}
              </div>
            ))}
          </div>

          <div className={'segments-rows'}>
            {/* Data columns */}
            {!!displayedSegments.length && displayedSegments.map((seg) => {
              const event = rcsMap[seg.uuid];

              return (
                <div key={seg.uuid} className='segment-row'>
                  <MainSegmentCell event={event} seg={seg} />
                  <div className={'segment-cell'}>
                    {event && event.status === 'Active' && event.conditions.map((condition, index) => {
                      const key = `${condition.id}-${index}`;
                      return <p key={key}>{condition.label}</p>;
                    })}
                  </div>
                  <div className={'segment-cell'}>{event && event.status === 'Active' && event.id}</div>
                  <div className={'segment-cell'}>{event && event.status === 'Active' && <FormattedDt date={event.first_reported.date} user={event.first_reported.user} />}</div>
                  <div className={'segment-cell'}>{event && <FormattedDt date={event.last_updated} user={event.user} />}</div>
                  <div className={'segment-cell'}>{event && event.status === 'Active' && <FormattedDt date={event.timing.nextUpdate} />}</div>
                </div>
              );
            })}

            {!displayedSegments.length &&
              <div className='empty-search'>No segments found using current filters.</div>
            }
          </div>
        </div> : <Spinner />
      }
    </div>
  );
}
