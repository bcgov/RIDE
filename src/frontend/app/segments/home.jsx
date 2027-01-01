// React
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from 'react';

// Navigation
import { useNavigate } from "react-router";

// Internal imports
import { AlertContext, AuthContext } from "../contexts";
import { clearRcs, confirmRcs, getRcs } from "../shared/data/roadConditions";
import { getServiceAreas } from "../shared/data/organizations";
import { getSegments, getRoutes } from "../shared/data/segments";
import { getConditionIcon } from '../events/icons';
import { RoadConditions } from "../events/references";
import { getInitialEvent } from '../events/forms';
import eventReducer from "../events/forms/reducer";
import Button from '../components/shared/Button';
import Checkbox from '../components/shared/Checkbox';
import ConfirmDialog from '../components/shared/ConfirmDialog';
import DateUserCell from '../components/shared/DateUserCell';
import IconButton from '../components/shared/IconButton';
import ListPage, { ListTable } from '../components/shared/ListPage';
import PanelShell from '../components/shared/PanelShell';
import SlidePanel from '../components/shared/SlidePanel';
import RIDEDropdown from '../components/shared/dropdown';
import { transform_road_abbreviations } from '../components/shared/helper';

// External imports
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faArrowsRotate, faCheckCircle, faSquare, faTrashCan } from '@fortawesome/pro-regular-svg-icons';

// Styling
import './home.scss';
import RIDECheckBoxes from "../components/shared/checkboxes.jsx";
import RcsForm, { getInitialRc } from "./forms.jsx";
import PanelHeading from "./PanelHeading.jsx";

export function meta() {
  return [
    { title: "RIDE Road conditions" },
  ];
}

// Of a bulk action, how many segments someone else changed first, which it left as they were
const getSkippedText = (count) => count === 1 ?
  '1 segment had changed and is still selected.' :
  `${count} segments had changed and are still selected.`;

export default function Home() {
  /* Setup */
  // Navigation
  const navigate = useNavigate();

  /* Hooks */
  // Context
  const { setAlertContext } = useContext(AlertContext);
  const { authContext } = useContext(AuthContext);

  // Refs
  const listRef = useRef();
  const applyRef = useRef();
  const conditionsRef = useRef();
  const choseConditionsRef = useRef(false);  // by hand, so other ticked segments don't change them
  const changedRowRef = useRef();  // the segment whose row buttons may be about to go

  // Base States
  const [ segments, setSegments ] = useState();
  const [ loadFailed, setLoadFailed ] = useState(false);
  const [ serviceAreas, setServiceAreas ] = useState([]);
  const [ routes, setRoutes ] = useState([]);

  // Displaying States
  const [ displayedSegments, setDisplayedSegments ] = useState();
  const [ displayedAreas, setDisplayedAreas ] = useState([]);
  const [ displayedRoutes, setDisplayedRoutes ] = useState([]);

  // Selected States
  const [ selectedRoute, setSelectedRoute ] = useState(JSON.parse(localStorage.getItem('segmentsRoute')) || 'All roads');
  const [ selectedArea, setSelectedArea ] = useState(JSON.parse(localStorage.getItem('segmentsArea')) || 'All service areas');
  localStorage.setItem('segmentsRoute', JSON.stringify(selectedRoute));
  localStorage.setItem('segmentsArea', JSON.stringify(selectedArea));

  // Helper States
  const [ rcsMap, setRcsMap ] = useState({});

  // Selection states
  const [ checkedSegs, setCheckedSegs ] = useState([]);
  const [ checkedConditions, setCheckedConditions ] = useState([]);

  // Row states
  const [ pendingSegs, setPendingSegs ] = useState([]);  // being cleared or reconfirmed
  const [ changedSegs, setChangedSegs ] = useState([]);  // just cleared or reconfirmed
  const [ clearedSegs, setClearedSegs ] = useState([]);  // cleared since the page loaded

  // Conditional states
  const [ showEventPanel, setShowEventPanel ] = useState(false);
  const [ clearing, setClearing ] = useState(null);  // the segment to confirm clearing, which can't be undone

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

  // Newer road conditions replace those of their segments
  const mergeRcs = useCallback((rcs) => {
    setRcsMap((prev) => {
      const newRcsMap = { ...prev };
      rcs.forEach(rc => { newRcsMap[rc.segment] = rc; });
      return newRcsMap;
    });
  }, []);

  const loadRcs = useCallback(() => getRcs().then(mergeRcs), [mergeRcs]);

  // Effects
  useEffect(() => {
    if (!authContext?.loginStateKnown) { return; }

    // Redirect to homepage if not logged in
    if (!authContext.username) {
      navigate('/', { replace: true });

    // DBC22-8073: road conditions are served only to users in an organization
    } else if (!authContext.is_verified) {
      navigate('/events/', { replace: true });
    }
  }, [authContext, navigate]);

  const isVerified = !!authContext?.is_verified;
  useEffect(() => {
    if (!isVerified) { return; }

    // With the road conditions, so that no segment looks clear while they load
    Promise.all([getSegments(), getRoutes(), loadRcs()]).then(([segData, routeData]) => {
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
    }).catch(() => setLoadFailed(true));

    getServiceAreas().then(data => { setServiceAreas(data); setDisplayedAreas(data); });
  }, [isVerified, loadRcs]);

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
  }, [selectedRoute, selectedArea, segments, routes, serviceAreas]);

  useEffect(() => {
    if (!checkedSegs.length) {
      setCheckedConditions([]);
      choseConditionsRef.current = false;
      return;
    }
    if (choseConditionsRef.current) { return; }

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

  // When a row's buttons go with the focus, it moves to the row's checkbox, which stays.
  // The Clear dialog can still have the focus then, so this runs again once that is gone
  const keepRowFocus = () => {
    const segPk = changedRowRef.current;
    if (!segPk || rcsMap[segPk]?.status === 'Active' || document.activeElement.closest('dialog')) { return; }

    changedRowRef.current = null;
    if (document.activeElement !== document.body) { return; }

    const checkbox = listRef.current.querySelector(`tr[data-id="${segPk}"] [role="checkbox"]`);
    (checkbox || listRef.current).focus({ preventScroll: true });
  };
  useLayoutEffect(keepRowFocus, [rcsMap]);

  // Publishing to one segment with active conditions updates them, so the preview has their reference
  const updatedRc = checkedSegs.length === 1 && rcsMap[checkedSegs[0]]?.status === 'Active' ?
    rcsMap[checkedSegs[0]] : null;
  const previewEvent = useMemo(
    () => updatedRc ? { ...event, id: updatedRc.id, version: updatedRc.version } : event,
    [event, updatedRc]
  );

  /* Handlers */
  const isActive = (segPk) => rcsMap[segPk]?.status === 'Active';

  // Once the page has updated: what held the focus goes, and the list may still be inert
  const focusNext = (ref) => requestAnimationFrame(() => ref.current?.focus({ preventScroll: true }));

  // The latest road conditions, for a row whose last change was refused
  const reloadRow = (segPk) => getRcs().then((rcs) => {
    changedRowRef.current = segPk;
    mergeRcs(rcs);
  });

  // Clears or reconfirms the segments with active conditions, and skips the others.
  // done: 'cleared' or 'reconfirmed'; bulk: for the ticked segments, unticks them after
  const sendRcs = (request, segPks, done, bulk) => {
    const activeSegs = segPks.filter(isActive);
    if (!activeSegs.length || activeSegs.some((pk) => pendingSegs.includes(pk))) { return; }

    changedRowRef.current = null;
    setPendingSegs((prev) => [...prev, ...activeSegs]);

    request(activeSegs.map((pk) => rcsMap[pk].uuid)).then(({ data }) => {
      // Those cleared by someone else just before a reconfirm come back as they are
      const isDone = (rc) => done === 'cleared' || rc.status === 'Active';
      const changed = data.filter(isDone).map((rc) => rc.segment);
      const skipped = activeSegs.filter((pk) => !changed.includes(pk));

      // Someone else changed them since the list loaded
      if (!changed.length) {
        setAlertContext({ message: 'Road conditions have changed. Check the latest and try again.' });
        reloadRow(activeSegs[0]).catch(() => {
          setAlertContext({ message: 'Road conditions have changed. Reload the page to see the latest.' });
        });
        return;
      }

      if (!bulk) { changedRowRef.current = activeSegs[0]; }
      mergeRcs(data);

      setChangedSegs(changed);
      if (done === 'cleared') { setClearedSegs((prev) => [...prev, ...changed]); }

      const message = changed.length === 1 ?
        `Segment road conditions ${done}` :
        `Road conditions ${done} for ${changed.length} segments`;

      // The ones someone else changed stay ticked, with their latest conditions
      if (skipped.length) {
        const setSkippedAlert = (advice) => setAlertContext({
          message: `${message}. ${getSkippedText(skipped.length)} ${advice}`,
          duration: 10000,
        });
        setSkippedAlert('Check the latest and try again.');
        setCheckedSegs((prev) => prev.filter((pk) => skipped.includes(pk)));
        reloadRow(skipped[0]).catch(() => setSkippedAlert('Reload the page to see the latest.'));
        return;
      }

      setAlertContext({ type: 'success', message });

      if (bulk) {
        setCheckedSegs([]);
        focusNext(listRef);
      }

    }).catch((error) => {
      setAlertContext({ message: error.data ? error.message : `Road conditions could not be ${done}` });
      // Some may have been saved before it failed. If this fails too, the alert stays about the first
      reloadRow(activeSegs[0]).catch(console.error);

    }).finally(() => {
      setPendingSegs((prev) => prev.filter((pk) => !activeSegs.includes(pk)));
    });
  }

  const clearConditions = (segPks, bulk) => sendRcs(clearRcs, segPks, 'cleared', bulk);

  const confirmClear = () => {
    setClearing(null);
    clearConditions([clearing.uuid]);
  }

  const reconfirmConditions = (segPks, bulk) => sendRcs(confirmRcs, segPks, 'reconfirmed', bulk);

  const toggleSegment = (segPk, checked) => {
    setCheckedSegs((prev) => checked ? [...prev, segPk] : prev.filter((pk) => pk !== segPk));
  }

  // Ticks or unticks the segments shown; any hidden by the filters stay as they are
  const toggleAll = (checked) => {
    const shown = displayedSegments.map((seg) => seg.uuid);
    setCheckedSegs((prev) => [...prev.filter((pk) => !shown.includes(pk)), ...(checked ? shown : [])]);
  }

  const uncheckAll = () => {
    setCheckedSegs([]);
    focusNext(listRef);
  }

  const chooseConditions = (conditions) => {
    choseConditionsRef.current = true;
    setCheckedConditions(conditions);
  }

  const applyConditions = () => {
    const rc = getInitialRc();

    // The message they have now, or none when they differ
    if (messages.length === 1) { rc.additional = messages[0]; }

    // Convert selected condition IDs to condition objects with id and label
    rc.conditions = checkedConditions
      .map((conditionId) => RoadConditions.find((condition) => condition.id === conditionId))
      .filter(Boolean)
      .map(({ id, label }) => ({ id, label }));

    dispatch({ type: 'reset form', value: rc, showPreview: true, showForm: true });
    setShowEventPanel(true);
  }

  const closeEventPanel = () => {
    dispatch({ type: 'reset form', cancel: true });
    setShowEventPanel(false);
  }

  const bulkUpdateCallback = ({ data }) => {
    mergeRcs(data);
    setChangedSegs([]);

    setAlertContext({
      type: 'success',
      message: `Road conditions updated for ${data.length} ${data.length === 1 ? 'segment' : 'segments'}`,
    });

    closeEventPanel();
    uncheckAll();
  }

  // The messages of the ticked segments, each once; '' for a segment without one
  const messages = [...new Set(checkedSegs.map((pk) => (isActive(pk) && rcsMap[pk].additional) || ''))];

  /* Rendering */
  // Sub-components
  const shownChecked = (displayedSegments || []).filter((seg) => checkedSegs.includes(seg.uuid)).length;
  const allShownChecked = shownChecked > 0 && shownChecked === displayedSegments.length;

  const columns = [
    {
      key: 'segments',
      minWidth: 280,
      label: (
        <div className={'segments-head'}>
          <Checkbox
            plain
            size="large"
            aria-label="Select all segments"
            checked={allShownChecked}
            indeterminate={shownChecked > 0 && !allShownChecked}
            disabled={!displayedSegments?.length}
            onChange={toggleAll} />
          Segments
        </div>
      ),
    },
    { key: 'conditions', label: 'Current conditions', width: 216, minWidth: 190 },
    { key: 'first', label: 'First reported', width: 216, minWidth: 180 },
    { key: 'last', label: 'Last updated', width: 216, minWidth: 180 },
    { key: 'next', label: 'Next update', width: 216, minWidth: 180 },
    { key: 'actions', hiddenLabel: 'Actions', width: 183, minWidth: 130 },
  ];

  const filters = <>
    <RIDEDropdown
      aria-label='Service area'
      items={['All service areas', ...displayedAreas]}
      handler={(area) => setSelectedArea(area)}
      value={selectedArea} />

    <RIDEDropdown
      aria-label='Road'
      tabIndex={checkedSegs.length > 0 ? -1 : undefined}  // it lies under the conditions panel
      items={['All roads', ...displayedRoutes]}
      handler={(route) => setSelectedRoute(route)}
      value={selectedRoute} />
  </>;

  const bulkPending = checkedSegs.some((pk) => pendingSegs.includes(pk));

  const selectBar = <>
    {/* A live status region, read out as rows are ticked */}
    <output className={checkedSegs.length > 0 ? 'segments-count' : ''}>
      {checkedSegs.length > 0 ? `${checkedSegs.length} selected` : 'No segments selected'}
    </output>

    {checkedSegs.some(isActive) && <>
      <Button
        variant="secondary"
        size="action"
        wide
        aria-disabled={bulkPending || undefined}
        onClick={() => reconfirmConditions(checkedSegs, true)}>
        Reconfirm selected
      </Button>

      <Button
        variant="secondary"
        size="action"
        wide
        aria-disabled={bulkPending || undefined}
        onClick={() => clearConditions(checkedSegs, true)}>
        Clear selected
      </Button>
    </>}
  </>;

  const renderRow = (seg) => {
    const event = rcsMap[seg.uuid];
    const active = isActive(seg.uuid);
    const reported = active || clearedSegs.includes(seg.uuid);  // a cleared row keeps its reference
    const pending = pendingSegs.includes(seg.uuid);

    return (
      <tr key={seg.uuid} data-id={seg.uuid}>
        <td>
          <div className={'ride-list-name'}>
            <Checkbox
              plain
              size="large"
              checked={checkedSegs.includes(seg.uuid)}
              onChange={(checked) => toggleSegment(seg.uuid, checked)}>
              {seg.name}
            </Checkbox>

            {checkedSegs.includes(seg.uuid) &&
              <button
                type="button"
                className={'segments-to-panel'}
                onClick={() => conditionsRef.current.querySelector('[role="checkbox"]').focus()}>
                Go to Update conditions
              </button>
            }

            {reported && <div className={'ride-list-reference'}>{event.id}</div>}
          </div>
        </td>

        <td>
          {active &&
            <ul className={'segment-conditions'}>
              {event.conditions.map((condition) => (
                <li key={condition.id}>
                  <FontAwesomeIcon icon={getConditionIcon(condition.id)} aria-hidden="true" />
                  <span>{condition.label}</span>
                </li>
              ))}
            </ul>
          }
        </td>

        <td>{reported && <DateUserCell date={event.first_reported.date} user={event.first_reported.user} />}</td>

        <td className={changedSegs.includes(seg.uuid) ? 'segment-changed' : ''}>
          {event && <DateUserCell date={event.last_updated} user={event.user} />}
        </td>

        <td>{active && <DateUserCell date={event.timing.nextUpdate} due />}</td>

        <td className={'segment-actions-cell'}>
          {active &&
            // The conditions panel lies over these, so then the keyboard skips them
            <div className={'segment-actions'} inert={checkedSegs.length > 0}>
              <IconButton
                variant="flyout"
                icon={faArrowsRotate}
                label={`Reconfirm conditions: ${seg.name}`}
                tooltip="Reconfirm conditions"
                disabled={pending}
                onClick={() => reconfirmConditions([seg.uuid])} />

              <IconButton
                variant="flyout"
                icon={faTrashCan}
                label={`Clear conditions: ${seg.name}`}
                tooltip="Clear conditions"
                disabled={pending}
                onClick={() => setClearing(seg)} />
            </div>
          }
        </td>
      </tr>
    );
  };

  const conditionsPanel = (
    <PanelShell
      title={<PanelHeading>Update conditions</PanelHeading>}
      actions={
        <Button variant="tertiary" size="xsmall" icon={faSquare} onClick={() => chooseConditions([])}>
          Unselect all
        </Button>
      }
      bodyScrolls={false}
      footer={<>
        <Button
          buttonRef={applyRef}
          icon={faCheckCircle}
          bold
          wide
          disabled={checkedConditions.length === 0 || bulkPending}
          onClick={applyConditions}>
          Apply to {checkedSegs.length > 1 ? `${checkedSegs.length} segments` : 'segment'}
        </Button>

        <Button variant="tertiary" wide onClick={uncheckAll}>Cancel</Button>
      </>}>

      <RIDECheckBoxes
        aria-label='Conditions'
        itemsList={RoadConditions.map((condition) => { return { id: condition.id, name: condition.label }; })}
        size="large"
        itemsState={checkedConditions}
        setItemsState={chooseConditions} />
    </PanelShell>
  );

  let emptyText = null;
  if (loadFailed) {
    emptyText = 'Road conditions could not be loaded. Reload the page to try again.';
  } else if (displayedSegments?.length === 0) {
    emptyText = 'No segments found using current filters.';
  }

  // Main Component
  return (
    <div className='segments-home'>
      {/* While the edit panel is open, the ticks it publishes to can't change */}
      <div className={'segments-main'} inert={showEventPanel}>
        <div className={'segments-list'} ref={listRef} tabIndex={-1}>
          <ListPage title="Road conditions" filters={filters}>
            <ListTable
              label="Road conditions"
              columns={columns}
              bar={selectBar}
              loading={!displayedSegments && !loadFailed}
              empty={emptyText}>
              {displayedSegments?.map(renderRow)}
            </ListTable>
          </ListPage>
        </div>

        <SlidePanel ref={conditionsRef} open={checkedSegs.length > 0} className={'conditions-panel'}>
          {conditionsPanel}
        </SlidePanel>
      </div>

      <SlidePanel open={showEventPanel} className={'rcs-panel'}>
        {showEventPanel &&
          <RcsForm
            segments={segments.filter((seg) => checkedSegs.includes(seg.uuid))}
            event={event}
            previewEvent={previewEvent}
            replacesMessages={messages.length > 1}
            dispatch={dispatch}
            cancel={() => {
              closeEventPanel();
              focusNext(applyRef);
            }}
            callback={bulkUpdateCallback}
            onFailure={loadRcs}
            setAlertContext={setAlertContext} />
        }
      </SlidePanel>

      <ConfirmDialog
        open={!!clearing}
        title={`Clear ${rcsMap[clearing?.uuid]?.id}?`}
        confirmLabel="Clear conditions"
        confirmIcon={faTrashCan}
        danger
        onConfirm={confirmClear}
        onCancel={() => setClearing(null)}
        onClosed={keepRowFocus}
      >
        Are you sure you want to clear the road conditions for {clearing?.name}?
      </ConfirmDialog>
    </div>
  );
}
