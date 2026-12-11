// React
import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';

// External imports
import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";
import {
  faArrowUpRightFromSquare, faCircleDot, faClock, faDoNotEnter, faLocationDot, faTriangleExclamation,
} from '@fortawesome/pro-regular-svg-icons';
import { faXmark } from '@fortawesome/pro-solid-svg-icons';
import * as turf from '@turf/turf';
import { format } from 'date-fns';
import { getLength } from 'ol/sphere';
import Skeleton from 'react-loading-skeleton';
import 'react-loading-skeleton/dist/skeleton.css';

// Internal imports
import { scheduleTitle } from './forms/schedules';
import { getConditionIcon, getPlainIcon } from './icons';
import { PHRASES_LOOKUP } from './references';
import { selectFeature } from '../components/Map/helpers';
import RIDEDropdown from "../components/shared/dropdown";
import StatusPill from '../components/shared/StatusPill';
import { post } from '../shared/helpers';
import { API_HOST } from '../env';

// Styling
import './Preview.scss';

const formatWhen = (date) => date ? format(new Date(date), "EEE, MMM d, yyyy 'at' h:mm aaa") : '';
const inEffectUntilFormat = (date) => date ? format(new Date(date), "h:mm a 'on' EEE, MMM d, yyyy") : '';

// Length in km of a saved route; the form writes "Linestring", the server "LineString"
function savedLength(geometry) {
  const line = (geometry?.geometries || []).find((geo) => geo.type?.toLowerCase() === 'linestring');
  if ((line?.coordinates?.length ?? 0) <= 1) { return null; }
  return turf.length(turf.lineString(line.coordinates));
}

// Planned event: the date range, or "From …, ongoing"
function inEffectRange(timing) {
  const { startTime, endTime, ongoing } = timing;
  if (startTime) {
    return (ongoing || !endTime)
      ? `From ${formatWhen(startTime)}, ongoing`
      : `${formatWhen(startTime)} to ${formatWhen(endTime)}`;
  }
  return (ongoing || !endTime) ? 'Until further notice' : `Until ${formatWhen(endTime)}`;
}

// A titled card in the preview body
function PreviewCard({ title, deep, children }) {
  return (
    <section className="event-preview-section">
      <h3 className="event-preview-section-title">{title}</h3>
      <div className={`event-preview-card ${deep ? 'event-preview-card--deep' : ''}`}>
        {children}
      </div>
    </section>
  );
}

// One line in a card, after its icon
function PreviewRow({ icon, children }) {
  return (
    <div className="event-preview-row">
      {icon && <FontAwesomeIcon icon={icon} className="event-preview-row-icon" aria-hidden="true" />}
      <span>{children}</span>
    </div>
  );
}

// Starts / Ends card on the location rail: the point name, then one nearby phrase per line
function RailPoint({ label, name, lines }) {
  return (
    <div className="event-preview-point">
      <span className="event-preview-point-label">{label}</span>
      <strong>{name}</strong>
      {lines.map((line) => <strong key={line}>{line}</strong>)}
    </div>
  );
}

// A rail point's name and lines: the nearby phrases, then any other text. DBC22-7472: an
// event in an avalanche area shows its point's name and description, without the nearby list
function railPoint(location, isAreaEvent) {
  if (isAreaEvent && location.point) {
    return { name: location.point.name, lines: location.point.description ? [location.point.description] : [] };
  }

  const lines = (location.nearby || []).map((loc) => loc.phrase);
  if (location.other && location.useOther) { lines.push(location.other); }
  return { name: location.name, lines };
}

// The heading: the road condition, chain-up, closure, or the severity and type
function previewTitle(event, displayed, conditions) {
  if (event.type === 'ROAD_CONDITION') { return conditions[0]?.label || 'Road condition'; }
  if (event.type === 'CHAIN_UP') { return 'Commercial chain-up'; }
  if (displayed.is_closure) { return 'Closure'; }
  return `${displayed.details.severity} ${displayed.type === 'Incident' ? 'incident' : 'delay'}`;
}

// Which pins aren't on a road
function pinError(startError, endError) {
  if (startError && endError) { return 'Start and end pins must be on valid roads'; }
  return startError ? 'Start pin must be on a valid road' : 'End pin must be on a valid road';
}

// Length in km to show: the one given, else the route being drawn, else the saved route's
function routeKm(lengthKm, liveMetres, geometry) {
  if (lengthKm != null) { return lengthKm; }
  return liveMetres > 0 ? liveMetres / 1000 : savedLength(geometry);
}

// Live route length in metres while the event is being edited on the map
function useLiveMetres(event, mapRef) {
  const editing = !!event.showForm && !event.preview;
  const routeGeometry = editing ? mapRef?.current?.route?.getGeometry() : null;
  const subscribeRoute = useCallback((onChange) => {
    if (!routeGeometry) { return () => {}; }
    routeGeometry.on('change', onChange);
    return () => routeGeometry.un('change', onChange);
  }, [routeGeometry]);
  return useSyncExternalStore(subscribeRoute, () => routeGeometry ? getLength(routeGeometry) : 0);
}

// Description / IVR with EventPreview (build_event_description). A saved event's
// text is asked for once per version, so polling doesn't post it again. A past
// version shows its own; null until known.
function useComputedText(event, displayed, onComputed) {
  const [computed, setComputed] = useState(null);

  const saved = !event.showForm && !event.showHistory && !!displayed.id;
  const requestKey = saved ? `${displayed.id} ${displayed.version} ${displayed.last_updated}` : displayed;
  useEffect(() => {
    if (event.preview) return;
    setComputed(null);
    const handle = setTimeout(() => {
      post(`${API_HOST}/api/events/description`, displayed)
        .then((data) => {
          const value = { description: data.description || '', ivr: data.ivr || '' };
          setComputed(value);
          onComputed?.(value);
        })
        .catch(() => {
          const value = { description: '', ivr: '' };
          setComputed(value);
          onComputed?.(value);
        });
    }, 250);
    return () => clearTimeout(handle);
  }, [requestKey, event.preview]);

  if (event.preview) {
    return { description: displayed.description || '', ivr: displayed.ivr || '' };
  }
  return { description: computed?.description, ivr: computed?.ivr };
}

// The segment picker and the awaiting approval pill. Beside an open edit panel its
// bar shows the pill instead (PanelPair.scss); the segment picker stays.
function StatusBar({ segments, selectedSeg, onSegment, awaitingApproval }) {
  return (
    <div className={`event-preview-status ${segments ? '' : 'panel-pair-status'}`}>
      {segments &&
        <RIDEDropdown
          label={'Preview'}
          extraClasses={'event-preview-segments'}
          items={segments}
          value={selectedSeg}
          handler={onSegment} />
      }

      {awaitingApproval &&
        <span className={`event-preview-status-pill ${segments ? 'panel-pair-status' : ''}`}>
          <StatusPill />
        </span>
      }
    </div>
  );
}

// The road, with its direction, then the start and end aliases when used
function RoadHeading({ road, direction, start, end, showAlias }) {
  return (
    <div>
      <h2 className="event-preview-road">{direction ? `${direction} on ${road}` : road}</h2>

      {showAlias && start.useAlias &&
        <div className="event-preview-alias">
          {start.alias}
          {end.alias && end.useAlias && end.alias !== start.alias && <>&nbsp;to {end.alias}</>}
        </div>
      }
    </div>
  );
}

// The chosen road condition segment
function SegmentHeading({ segment }) {
  return (
    <div>
      <h2 className="event-preview-road">{segment.name}</h2>
      {segment.description &&
        <div className="event-preview-alias">{segment.description}</div>
      }
    </div>
  );
}

// A chain-up's name, where it is and who it applies to
function ChainupCards({ event }) {
  return (
    <>
      <h2 className="event-preview-road">{event.name || event.chainup.name}</h2>

      <PreviewCard title="Detailed location">{event.chainup.description}</PreviewCard>

      <PreviewCard title="Who does this impact?">
        Chain-up requirements apply to a commercial vehicle with a weight of 11,794 kg or greater
      </PreviewCard>
    </>
  );
}

// Starts, then for a linear event the length and Ends
function LocationRail({ startPoint, endPoint, isLinear, km }) {
  const showKm = km != null && km >= 0.1;

  return (
    <section className={`event-preview-rail ${isLinear ? 'event-preview-rail--linear' : ''}`} aria-label="Location">
      <FontAwesomeIcon icon={faCircleDot} className="event-preview-rail-start" aria-hidden="true" />
      <RailPoint label="Starts" name={startPoint.name} lines={startPoint.lines} />

      {isLinear && <>
        {showKm ?
          <span className="event-preview-km">For {Math.round(km * 10) / 10} km</span> :
          <span className="event-preview-rail-gap" />
        }

        <FontAwesomeIcon icon={faLocationDot} className="event-preview-rail-end" aria-hidden="true" />
        <RailPoint label="Ends" name={endPoint.name} lines={endPoint.lines} />
      </>}
    </section>
  );
}

// Traffic impact, Conditions, Restrictions and Estimated delay, each when it has any
function ImpactCards({ displayed, conditions, showRestrictions }) {
  return (
    <>
      {displayed.impacts.length > 0 &&
        <PreviewCard title="Traffic impact" deep>
          {displayed.impacts.map((impact) => (
            <PreviewRow key={impact.id ?? impact.label} icon={/delay/i.test(impact.label) ? faClock : faDoNotEnter}>
              {impact.label}
            </PreviewRow>
          ))}
        </PreviewCard>
      }

      {conditions.length > 0 &&
        <PreviewCard title="Conditions" deep>
          {conditions.map((condition) => (
            <PreviewRow key={condition.id} icon={getConditionIcon(condition.id)}>{condition.label}</PreviewRow>
          ))}
        </PreviewCard>
      }

      {showRestrictions && displayed.restrictions.length > 0 &&
        <PreviewCard title="Restrictions" deep>
          {displayed.restrictions.map((restriction) => (
            <PreviewRow key={restriction.id ?? restriction.label} icon={faTriangleExclamation}>
              {restriction.label}&nbsp;{restriction.text}
            </PreviewRow>
          ))}
        </PreviewCard>
      }

      {displayed.delays.amount > 0 &&
        <PreviewCard title="Estimated delay" deep>
          <PreviewRow icon={faClock}>
            Estimated {displayed.delays.amount} {displayed.delays.unit} delay
          </PreviewRow>
        </PreviewCard>
      }
    </>
  );
}

// A planned event's In effect range and schedules
function InEffectCard({ timing }) {
  return (
    <PreviewCard title="In effect">
      <div className="event-preview-line">{inEffectRange(timing)}</div>
      {(timing.schedules || []).map((schedule) => (
        <div key={schedule.id} className="event-preview-line">{scheduleTitle(schedule)}</div>
      ))}
    </PreviewCard>
  );
}

// Notes or Additional information, and the More information link
function AdditionalCard({ displayed, isRoadCondition }) {
  return (
    <PreviewCard title={isRoadCondition ? 'Notes' : 'Additional information'}>
      {displayed.additional &&
        <div className="event-preview-additional">{displayed.additional}</div>
      }

      {displayed?.external?.url &&
        <a className="event-preview-more" href={displayed.external.url}>
          More information
          <FontAwesomeIcon icon={faArrowUpRightFromSquare} aria-hidden="true" />
        </a>
      }
    </PreviewCard>
  );
}

// Description and IVR, with the IVR's length out of 480; skeletons until they're known
function TextCards({ description, ivr }) {
  return <>
    <PreviewCard title="Description">
      {description == null ?
        <Skeleton width="100%" height={16} count={2} /> :
        description
      }
    </PreviewCard>

    <div>
      <PreviewCard title="IVR">
        {ivr == null ?
          <Skeleton width="100%" height={16} count={4} /> :
          ivr
        }
      </PreviewCard>

      {ivr &&
        <div className={'event-preview-count' + (ivr.length > 480 ? ' event-preview-count--error' : '')}>{ivr.length}/480</div>
      }
    </div>
  </>;
}

// Last update or Cleared, Next update and End time, when they apply
function TimingCards({ event, displayed, lastUpdated, nextUpdate }) {
  const inactive = displayed?.status === 'Inactive';
  const showNext = ['Incident', 'ROAD_CONDITION', 'CHAIN_UP'].includes(event.type) && !inactive &&
    !!nextUpdate && !Number.isNaN(nextUpdate.getTime());

  return <>
    {!Number.isNaN(lastUpdated.getTime()) &&
      <PreviewCard title={inactive ? 'Cleared' : 'Last update'}>
        {formatWhen(lastUpdated)}
      </PreviewCard>
    }

    {showNext &&
      <PreviewCard title="Next update">{formatWhen(nextUpdate)}</PreviewCard>
    }

    {displayed.type === 'Incident' && displayed.timing.endTime &&
      <PreviewCard title="End time">{formatWhen(displayed.timing.endTime)}</PreviewCard>
    }
  </>;
}

// Props:
//   event, dispatch, mapRef: the event, its form's dispatch and the map, as before
//   segments: road condition segments, picked in the dark bar
//   onComputed: called with the server's { description, ivr }
//   hideRestrictions: leaves out the Restrictions card (always left out for an avalanche area's events)
//   lengthKm: length to show on the location rail, in place of the route's
export default function Preview({ event, dispatch, mapRef, segments, onComputed, hideRestrictions, lengthKm }) {
  const displayed = event.preview || event;

  const start = displayed.location.start || {};
  const end = displayed.location.end || {};

  const isAreaEvent = !!displayed.location.avalanche;
  const samePoint = isAreaEvent && !!start.point && start.point.id === end.point?.id;
  const isLinear = !!end.name && !samePoint;

  // Timing
  const nextUpdate = displayed?.timing?.nextUpdate ? new Date(displayed.timing.nextUpdate) : null;
  const lastUpdated = displayed.last_updated ? new Date(displayed.last_updated) : new Date(Date.now());

  const cleared = displayed.status === 'Inactive' && (!displayed.approved || lastUpdated > Date.now() - 60000 * 15);  // TODO: time window move to env variable

  const icon = getPlainIcon(displayed, 'static');

  // States
  const [selectedSeg, setSelectedSeg] = useState(segments ? segments[0] : null);

  const liveMetres = useLiveMetres(event, mapRef);
  const { description, ivr } = useComputedText(event, displayed, onComputed);

  const conditions = displayed.conditions || [];

  const isRoadCondition = event.type === 'ROAD_CONDITION';
  const isChainup = event.type === 'CHAIN_UP';
  const isMajor = !isRoadCondition && !isChainup &&
    (displayed.is_closure || displayed.details.severity.startsWith('Major'));

  const title = previewTitle(event, displayed, conditions);
  const cause = PHRASES_LOOKUP[displayed.details.situation];

  const startError = start.name === 'error';
  const endError = end.name === 'error';
  const hasError = startError || endError;

  let road = start.name;
  if (isLinear && end.name !== start.name) { road = `${start.name} to ${end.name}`; }
  const direction = !isRoadCondition && displayed.details?.direction;

  const theme = (isChainup && 'chainup') || (isMajor && 'major') || 'minor';
  const awaitingApproval = displayed.approved === false;
  const showStatusBar = awaitingApproval || !!segments;

  const close = () => {
    if (displayed.showForm) {
      dispatch({ type: 'set', value: { showPreview: false } });
    } else {
      if (mapRef.current) {
        selectFeature(mapRef.current, null);
      }
      dispatch({ type: 'reset form' });
    }
  };

  /* Rendering */
  // Main component
  return (
    <section
      aria-label="Event preview"
      className={`event-preview event-preview--${theme} ${displayed.status === 'Inactive' ? 'event-preview--inactive' : ''} ${cleared ? 'event-preview--cleared' : ''}`}>

      {showStatusBar &&
        <StatusBar
          segments={segments}
          selectedSeg={selectedSeg}
          onSegment={setSelectedSeg}
          awaitingApproval={awaitingApproval} />
      }

      <div className="event-preview-head">
        <img className="event-preview-icon" src={icon} alt="" />

        <div className="event-preview-heading">
          <strong>{title}</strong>
          {cause && <span>{cause}</span>}
        </div>

        <button type="button" className="event-preview-close" aria-label="Close preview" onClick={close}>
          <FontAwesomeIcon icon={faXmark} aria-hidden="true" />
        </button>
      </div>

      <div className="event-preview-scroll">
        <div className="event-preview-content">
          {displayed.version !== event.version &&
            <div className="event-preview-version">
              {`Version ${displayed.version} at ${inEffectUntilFormat(displayed.last_updated)}`}
            </div>
          }

          {hasError &&
            <h2 className="event-preview-road event-preview-road--error">{pinError(startError, endError)}</h2>
          }

          {!segments && !isChainup && !hasError &&
            <RoadHeading road={road} direction={direction} start={start} end={end} showAlias={!isRoadCondition} />
          }

          {selectedSeg && <SegmentHeading segment={selectedSeg} />}

          {isChainup && event.chainup && <ChainupCards event={event} />}

          {start.name && !hasError &&
            <LocationRail
              startPoint={railPoint(start, isAreaEvent)}
              endPoint={railPoint(end, isAreaEvent)}
              isLinear={isLinear}
              km={routeKm(lengthKm, liveMetres, displayed.geometry)} />
          }

          <ImpactCards displayed={displayed} conditions={conditions} showRestrictions={!hideRestrictions && !isAreaEvent} />

          {displayed.type === 'Planned event' && <InEffectCard timing={displayed.timing} />}

          {(displayed.additional || displayed?.external?.url) &&
            <AdditionalCard displayed={displayed} isRoadCondition={isRoadCondition} />
          }

          {!isChainup && <TextCards description={description} ivr={ivr} />}

          <TimingCards event={event} displayed={displayed} lastUpdated={lastUpdated} nextUpdate={nextUpdate} />
        </div>

        {displayed.id &&
          <div className="event-preview-ref">
            Reference ID: {displayed.id} v{displayed.version}
          </div>
        }
      </div>
    </section>
  );
}
