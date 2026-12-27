// React
import { useCallback, useEffect, useReducer, useRef, useState, useSyncExternalStore } from 'react';

// External imports
import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";
import {
  faArrowUpRightFromSquare, faCircleDot, faCircleExclamation, faClock, faDoNotEnter, faLocationDot, faTriangleExclamation,
} from '@fortawesome/pro-regular-svg-icons';
import { faMapPin, faXmark } from '@fortawesome/pro-solid-svg-icons';
import * as turf from '@turf/turf';
import { tz } from '@date-fns/tz';
import { format, formatDistanceStrict } from 'date-fns';
import { getLength } from 'ol/sphere';
import Skeleton from 'react-loading-skeleton';
import 'react-loading-skeleton/dist/skeleton.css';

// Internal imports
import { scheduleTitle } from './forms/schedules';
import { getTz } from './forms/shared';
import History from './History/History';
import VersionStamp from './History/VersionStamp';
import { getDelayAmount } from './delays';
import icons, { getConditionIcon, getPreviewIcon } from './icons';
import { IVR_MAX_LENGTH, PHRASES_LOOKUP, ROAD_PENDING } from './references';
import RIDEDropdown from "../components/shared/dropdown";
import StatusPill from '../components/shared/StatusPill';
import Switch from '../components/shared/Switch';
import Tooltip from '../components/shared/Tooltip';
import { ONE_MINUTE_MS, ONE_SECOND_MS } from '../shared';
import { getShownAlias } from '../shared/helpers';
import { previewStatus } from './previewStatus';
import { getRestrictionText } from './restrictions';
import useComputedText from './useComputedText';

// Styling
import './Preview.scss';

// In the browser's time zone
const formatWhen = (date) => date ? `${format(new Date(date), "MMM d, yyyy 'at' h:mm aaa")} ${getTz(date)}` : '';
const formatInEffect = (date) => {
  const when = new Date(date);
  return `${format(when, 'h:mm aaa')} ${getTz(when)} on ${format(when, 'EEEE, MMMM d, yyyy')}`;
};

const CHAINUP_REQUIREMENTS_URL = 'https://www2.gov.bc.ca/gov/content/transportation/driving-and-cycling/traveller-information/seasonal/winter-driving/commercial';

// Length in km of a saved route; the form writes "Linestring", the server "LineString"
function savedLength(geometry) {
  const line = (geometry?.geometries || []).find((geo) => geo.type?.toLowerCase() === 'linestring');
  if ((line?.coordinates?.length ?? 0) <= 1) { return null; }
  return turf.length(turf.lineString(line.coordinates));
}

// Planned event: when it starts, when it's set, and until when. One in an avalanche area is in
// effect for whole days, those in its own time zone. An incident has no start, and ends only
// when it has an end time
function inEffectRange({ type, timing, location }) {
  const isPlanned = type === 'Planned event';
  const { endTime } = timing;
  const startTime = isPlanned && timing.startTime;
  const ongoing = isPlanned && timing.ongoing;
  const zone = location.start?.timezone;
  const formatDay = (date) => format(new Date(date), 'EEEE, MMMM d, yyyy', zone ? { in: tz(zone) } : undefined);
  const describe = isPlanned && location.avalanche ? formatDay : formatInEffect;

  const until = (ongoing || !endTime) ? 'until further notice' : `until ${describe(endTime)}`;
  return startTime ? `From ${describe(startTime)} ${until}` : `U${until.slice(1)}`;
}

// Closures, then delays; anything else gets the general icon
function impactIcon(impact) {
  if (impact.closed || /clos|block|reduced/i.test(impact.label)) { return faDoNotEnter; }
  return /delay|behind schedule|wait/i.test(impact.label) ? faClock : faCircleExclamation;
}

// What getPreviewIcon goes by for the colours of a status. It turns a clearing from green to
// grey by the time since the last update
const ICON_OVERRIDES = {
  awaiting: { status: 'Active' },
  cleared: { approved: false },
  expired: { last_updated: 0 },
};

// The icon in the colours of the status. A chain-up's has no direction letter here
function previewIcon(displayed, status) {
  const event = { ...displayed, ...ICON_OVERRIDES[status] };
  if (event.type === 'CHAIN_UP' && event.status === 'Active') { return icons.chainup.active.static; }
  return getPreviewIcon(event);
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
      {icon &&
        <FontAwesomeIcon
          icon={icon}
          className="event-preview-row-icon"
          preserveAspectRatio="xMinYMid"
          aria-hidden="true" />
      }
      <span>{children}</span>
    </div>
  );
}

// A link that opens in a new tab, so a form being filled in stays open
function ExternalLink({ href, children }) {
  return (
    <span className="event-preview-external">
      <a href={href} target="_blank" rel="noopener noreferrer" aria-label={`${children} (opens in a new tab)`}>
        {children}
      </a>
      <FontAwesomeIcon icon={faArrowUpRightFromSquare} aria-hidden="true" />
    </span>
  );
}

// '4 minutes from now' or '1 hour ago', kept current, with the date and time on hover
// or keyboard focus. past: never ahead of now, when the server's clock is
function RelativeTime({ date, past }) {
  const [, refresh] = useReducer((count) => count + 1, 0);

  useEffect(() => {
    const timer = setInterval(refresh, 10 * ONE_SECOND_MS);
    return () => clearInterval(timer);
  }, []);

  const now = Date.now();
  const time = past ? Math.min(date.getTime(), now) : date.getTime();
  const distance = Math.abs(time - now) < ONE_MINUTE_MS ? 'Less than a minute' : formatDistanceStrict(time, now);
  const relative = `${distance} ${time > now ? 'from now' : 'ago'}`;
  const exact = formatWhen(date);

  return (
    <Tooltip text={exact}>
      <button type="button" className="event-preview-relative" aria-label={`${relative}, ${exact}`}>
        <time dateTime={date.toISOString()}>{relative}</time>
      </button>
    </Tooltip>
  );
}

// A point's references, one per line. They can repeat, so the key counts those before it
function ReferenceLines({ lines }) {
  const keyed = lines.map((line, ii) => {
    const repeat = lines.slice(0, ii).filter((earlier) => earlier === line).length;
    return { line, key: `${line} ${repeat}` };
  });
  return keyed.map(({ line, key }) => <strong key={key}>{line}</strong>);
}

// Starts / Ends card on the location rail
function RailPoint({ label, lines }) {
  return (
    <div className="event-preview-point">
      <span className="event-preview-point-label">{label}</span>
      <ReferenceLines lines={lines} />
    </div>
  );
}

// A point's references: the nearby phrases, then any other text. The road is in the
// heading, so its name only comes first when asked for, or alone without references.
// A point of an avalanche area has its own name and description
function pointLines(location, withName) {
  const { point } = location;
  const lines = point ?
    [point.name, point.description].filter(Boolean) :
    (location.nearby || []).map((loc) => loc.phrase);
  if (location.other && location.useOther) { lines.push(location.other); }
  return withName || !lines.length ? [location.name, ...lines] : lines;
}

// The heading: road condition, chain-up, closure, or the severity and type
function previewTitle(event, displayed) {
  if (event.type === 'ROAD_CONDITION') { return 'Road condition'; }
  if (event.type === 'CHAIN_UP') { return 'Commercial chain-up'; }
  if (displayed.is_closure) { return 'Closure'; }
  return `${displayed.details.severity} ${displayed.type === 'Incident' ? 'incident' : 'planned event'}`;
}

// Under the title: the first road condition, or the situation
function previewCause(event, displayed) {
  if (event.type === 'ROAD_CONDITION') { return displayed.conditions?.[0]?.label; }
  return PHRASES_LOOKUP[displayed.details.situation];
}

// The theme: by how it ended, else by what it is and how severe
function previewTheme(event, displayed, status) {
  if (status === 'expired') { return 'expired'; }
  if (['cleared', 'clearing'].includes(status)) { return 'cleared'; }
  if (event.type === 'CHAIN_UP') { return 'chainup'; }
  if (event.type === 'ROAD_CONDITION') { return 'minor'; }
  return displayed.is_closure || displayed.details.severity.startsWith('Major') ? 'major' : 'minor';
}

// The classes for the theme and for the layouts that differ
function previewClass(event, theme, segments) {
  const names = ['event-preview', `event-preview--${theme}`];
  if (event.type === 'CHAIN_UP') { names.push('event-preview--chainup-layout'); }
  if (event.type === 'ROAD_CONDITION') { names.push('event-preview--condition-layout'); }
  if (segments) { names.push('event-preview--segments'); }
  return names.join(' ');
}

// 'Northbound on Highway 97', or 'Both directions on Highway 97'
function roadHeading(road, direction) {
  if (!direction || road === ROAD_PENDING) { return road; }
  return `${direction} on ${road}`;
}

// A point, with words in place of its road's name while that is looked up
function withRoadName(point) {
  return point?.name === 'pending' ? { ...point, name: ROAD_PENDING } : point || {};
}

// The road, or both when it ends on another one
function roadName(start, end, roadsDiffer) {
  if (!roadsDiffer) { return start.name; }
  return [start.name, end.name].includes(ROAD_PENDING) ? ROAD_PENDING : `${start.name} to ${end.name}`;
}

// Which pins aren't on a road, or else that the road could not be looked up
function pinError(start, end) {
  const isOffRoad = ({ name, lookupFailed }) => name === 'error' && !lookupFailed;
  if (isOffRoad(start) && isOffRoad(end)) { return 'Start and end pins must be on valid roads'; }
  if (isOffRoad(start)) { return 'Start pin must be on a valid road'; }
  return isOffRoad(end) ? 'End pin must be on a valid road' : 'The road could not be looked up';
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

// The IVR: from the server's text when that's given, else asked for here and handed on
function useIvr(event, computed, onComputed) {
  const ownText = useComputedText(computed === undefined ? event : null);
  useEffect(() => {
    if (ownText) { onComputed?.(ownText); }
  }, [ownText?.description, ownText?.ivr]);
  return (computed === undefined ? ownText : computed)?.ivr;
}

// The dark bar: the status pill, the segment picker, the View history switch and a chain-up's
// Close. onHistory: only given when there's history to switch to
function StatusBar({ segments, selectedSeg, onSegment, status, showHistory, onHistory, onClose }) {
  return (
    <div className="event-preview-status">
      {status &&
        <span className="event-preview-status-pill">
          <StatusPill status={status} />
        </span>
      }

      {segments &&
        <RIDEDropdown
          aria-label="Segment to preview"
          size="medium"
          extraClasses="event-preview-segments"
          items={segments}
          value={selectedSeg}
          handler={onSegment} />
      }

      {onHistory &&
        <Switch
          className="event-preview-history-switch"
          label="View history"
          checked={showHistory}
          onChange={onHistory} />
      }

      {onClose &&
        <button type="button" className="event-preview-bar-close" aria-label="Close preview" onClick={onClose}>
          <span>Close</span>
          <FontAwesomeIcon icon={faXmark} aria-hidden="true" />
        </button>
      }
    </div>
  );
}

// Over the head: which past version is shown, else the dark bar when there's something in it.
// besideForm: the form's own bar has the status
function PreviewBar({ event, displayed, status, segments, besideForm, hasHistory, onHistory, onClose, ...shown }) {
  if (displayed.version !== event.version) {
    return <div className="event-preview-past"><VersionStamp event={displayed} /></div>;
  }

  const isChainup = event.type === 'CHAIN_UP';
  const hasPicker = segments?.length > 1;
  const hasStatus = status && !besideForm;
  if (!hasStatus && !hasPicker && !isChainup) { return null; }

  return (
    <StatusBar
      {...shown}
      status={status}
      segments={hasPicker ? segments : null}
      onHistory={hasHistory ? onHistory : null}
      onClose={isChainup ? onClose : null} />
  );
}

// The road, with its direction, then the start and end aliases when used
function RoadHeading({ road, direction, start, end }) {
  const startAlias = getShownAlias(start);
  const endAlias = getShownAlias(end);

  return (
    <div className="event-preview-title">
      <h2 className="event-preview-road">{roadHeading(road, direction)}</h2>

      {startAlias &&
        <div className="event-preview-alias">
          {startAlias}
          {endAlias && endAlias !== startAlias && <>&nbsp;to {endAlias}</>}
        </div>
      }
    </div>
  );
}

// A road condition's segment
function SegmentHeading({ name, description }) {
  return (
    <div className="event-preview-title">
      <h2 className="event-preview-road">{name}</h2>
      {description &&
        <div className="event-preview-alias">{description}</div>
      }
    </div>
  );
}

// Which pins aren't on a road, else the segment, else the road. A chain-up's is with its cards
function PreviewHeading({ event, displayed, start, end, road, segment, selectedSeg }) {
  if (start.name === 'error' || end.name === 'error') {
    return <h2 className="event-preview-road event-preview-road--error">{pinError(start, end)}</h2>;
  }
  if (segment) {
    return <SegmentHeading name={selectedSeg ? segment.name : road} description={segment.description} />;
  }
  if (event.type === 'CHAIN_UP') { return null; }

  const direction = event.type !== 'ROAD_CONDITION' && displayed.details.direction; // not asked for a road condition
  return <RoadHeading road={road} direction={direction} start={start} end={end} />;
}

// A chain-up: where it is, its times once it has been enabled, and who it applies to
function ChainupCards({ event, showTimes, lastUpdated, nextUpdate }) {
  return (
    <>
      <h2 className="event-preview-road event-preview-title">{event.name || event.chainup.name}</h2>

      {event.chainup.description &&
        <PreviewCard title="Description" deep>{event.chainup.description}</PreviewCard>
      }

      {showTimes && <>
        <PreviewCard title="Last update"><RelativeTime date={lastUpdated} past /></PreviewCard>
        {nextUpdate &&
          <PreviewCard title="Next update"><RelativeTime date={nextUpdate} /></PreviewCard>
        }
      </>}

      <PreviewCard title="Who does this impact?">
        <ExternalLink href={CHAINUP_REQUIREMENTS_URL}>Chain-up requirements</ExternalLink>
        {' '}apply to Commercial Vehicles with a weight of 11,794 kg or greater.
      </PreviewCard>
    </>
  );
}

// A point event's references, after a pin
function LocationCard({ lines }) {
  return (
    <PreviewCard title="Location" deep>
      <div className="event-preview-location">
        <FontAwesomeIcon icon={faMapPin} className="event-preview-row-icon" aria-hidden="true" />
        <div className="event-preview-location-lines">
          <ReferenceLines lines={lines} />
        </div>
      </div>
    </PreviewCard>
  );
}

// A linear event: Starts, the length and Ends
function LocationRail({ startLines, endLines, km }) {
  const showKm = km != null && km >= 0.1;

  return (
    <section className="event-preview-rail" aria-label="Location">
      <FontAwesomeIcon icon={faCircleDot} className="event-preview-rail-start" aria-hidden="true" />
      <RailPoint label="Starts" lines={startLines} />

      {showKm ?
        <span className="event-preview-km">For {Math.round(km * 10) / 10} km</span> :
        <span className="event-preview-rail-gap" />
      }

      <FontAwesomeIcon icon={faLocationDot} className="event-preview-rail-end" aria-hidden="true" />
      <RailPoint label="Ends" lines={endLines} />
    </section>
  );
}

// Traffic impact, starting with the estimated delay, and a road condition's conditions.
// showNone: says so when there is no impact, instead of leaving the card out
function ImpactCards({ displayed, conditions, showNone }) {
  const { unit } = displayed.delays;
  const amount = getDelayAmount(displayed.delays);
  const hasImpact = amount > 0 || displayed.impacts.length > 0;

  return (
    <>
      {(hasImpact || showNone) &&
        <PreviewCard title="Traffic impact" deep>
          {!hasImpact && 'None'}
          {amount > 0 &&
            <PreviewRow icon={faClock}>Estimated {amount} {(unit || 'minutes').replace(/s$/, '')} delay</PreviewRow>
          }
          {displayed.impacts.map((impact) => (
            <PreviewRow key={impact.id ?? impact.label} icon={impactIcon(impact)}>{impact.label}</PreviewRow>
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
    </>
  );
}

function RestrictionsCard({ restrictions }) {
  return (
    <PreviewCard title="Restrictions" deep>
      {restrictions.map((restriction) => (
        <PreviewRow key={restriction.id ?? restriction.label} icon={faTriangleExclamation}>
          {getRestrictionText(restriction)}
        </PreviewRow>
      ))}
    </PreviewCard>
  );
}

// When the event is in effect, and a planned event's schedules
function InEffectCard({ displayed }) {
  const { timing } = displayed;

  return (
    <PreviewCard title="In effect" deep>
      <div className="event-preview-line">{inEffectRange(displayed)}</div>
      {(timing.schedules || []).map((schedule) => (
        <div key={schedule.id} className="event-preview-line">{scheduleTitle(schedule)}</div>
      ))}
    </PreviewCard>
  );
}

// Notes or Additional information, ending with the link. The link follows the text on the
// same line when that ends as a sentence
function AdditionalCard({ displayed, isRoadCondition }) {
  const text = (displayed.additional || '').trim();
  const url = displayed.external?.url;

  return (
    <PreviewCard title={isRoadCondition ? 'Notes' : 'Additional information'} deep>
      <div className="event-preview-additional">
        {text}
        {text && url && (/[.!?]$/.test(text) ? ' ' : '\n')}
        {url && <>See <ExternalLink href={url}>website</ExternalLink> for more information.</>}
      </div>
    </PreviewCard>
  );
}

// The IVR, a skeleton until it's known, and an error when it's too long.
// Left out when there's none.
function IvrCard({ ivr }) {
  if (ivr === '') { return null; }

  return (
    <div>
      <PreviewCard title="IVR" deep>
        {ivr ?? <Skeleton width="100%" height={16} count={4} />}
      </PreviewCard>

      {ivr?.length > IVR_MAX_LENGTH &&
        <div className="event-preview-ivr-error">
          IVR message exceeds {IVR_MAX_LENGTH} characters (currently {ivr.length}).
        </div>
      }
    </div>
  );
}

// Last update, or when it was cleared or expired, then Next update and End time when they apply
function TimingCards({ event, displayed, status, lastUpdated, nextUpdate }) {
  const ended = { cleared: 'Cleared', expired: 'Expired' }[status];
  const showNext = ['Incident', 'ROAD_CONDITION'].includes(event.type) && !!nextUpdate;

  return <>
    <PreviewCard title={ended || 'Last update'}>
      {formatWhen((ended && displayed.last_inactivated) || lastUpdated)}
    </PreviewCard>

    {showNext &&
      <PreviewCard title="Next update">
        {event.type === 'ROAD_CONDITION' ? <RelativeTime date={nextUpdate} /> : formatWhen(nextUpdate)}
      </PreviewCard>
    }

    {displayed.type === 'Incident' && displayed.timing.endTime &&
      <PreviewCard title="End time">{formatWhen(displayed.timing.endTime)}</PreviewCard>
    }
  </>;
}

const validDate = (value) => {
  const date = value ? new Date(value) : null;
  return Number.isNaN(date?.getTime()) ? null : date;
};

// Props:
//   event: the event
//   onClose: called by Close and Escape
//   mapRef: the map, for the length of a route being drawn in the form
//   segments: road condition segments, one shown at a time. With more than one they are
//     picked in the dark bar. The panel around them does the closing
//   computed: the server's { description, ivr }, null until known. When left out, the preview
//     asks for it and calls onComputed with it
//   lengthKm: length to show on the location rail, in place of the route's
//   ref: the preview, which can take the focus
export default function Preview({
  ref, event, onClose, mapRef, segments, computed, onComputed, lengthKm,
}) {
  /* Setup */
  const displayed = event.preview || event;

  const start = withRoadName(displayed.location.start);
  const end = withRoadName(displayed.location.end);

  // The points of an avalanche area; while they are being chosen both can be the same
  const isAreaEvent = !!displayed.location.avalanche;
  const samePoint = isAreaEvent && !!start.point && start.point.id === end.point?.id;
  const isLinear = !!end.name && !samePoint;

  const isRoadCondition = event.type === 'ROAD_CONDITION';
  const isChainup = event.type === 'CHAIN_UP';

  const conditions = displayed.conditions || [];
  const cause = previewCause(event, displayed);

  const lastUpdated = validDate(displayed.last_updated) || new Date();
  const nextUpdate = validDate(displayed.timing?.nextUpdate);

  // A chain-up that was never enabled has no event yet, so no times or reference of its own
  const hasEvent = !isChainup || !!displayed.last_updated;

  /* Hooks */
  const [selectedSeg, setSelectedSeg] = useState(segments ? segments[0] : null);
  const [historyId, setHistoryId] = useState(null); // the event whose history is switched on

  const liveMetres = useLiveMetres(event, mapRef);
  const ivr = useIvr(event, computed, onComputed);

  /* Helpers */
  const status = previewStatus(displayed);
  const isActive = displayed.status !== 'Inactive';

  // Beside the event form, whose bar has the status and which has its own history tab
  const besideForm = !segments && (event.showForm || event.showHistory);
  const hasHistory = !!status && !!event.id && !isChainup && !segments && !besideForm;
  const showHistory = hasHistory && historyId === event.id;

  const theme = previewTheme(event, displayed, status);

  const roadsDiffer = isLinear && end.name !== start.name;
  const road = roadName(start, end, roadsDiffer);
  const segment = selectedSeg || (isRoadCondition && displayed.segment);
  const hasLocation = !!start.name && start.name !== 'error' && end.name !== 'error' && !segment && !isChainup;

  // What was in focus when the preview opened, to go back to on close
  const openerRef = useRef(null);
  useEffect(() => { openerRef.current = document.activeElement; }, []);

  // Or when it is given the focus, for a preview that was open already
  const rememberOpener = (e) => {
    if (e.target === e.currentTarget && e.relatedTarget && !e.currentTarget.contains(e.relatedTarget)) {
      openerRef.current = e.relatedTarget;
    }
  };

  /* Handlers */
  const close = () => {
    openerRef.current?.focus();
    onClose();
  };

  const closeOnEscape = (e) => {
    if (e.key !== 'Escape' || e.defaultPrevented) { return; }
    e.preventDefault();  // it closes one thing, so not also what the page has open
    close();
  };

  /* Rendering */
  // Sub Components
  const body = (
    <>
      {isChainup && event.chainup &&
        <ChainupCards event={event} showTimes={hasEvent} lastUpdated={lastUpdated} nextUpdate={isActive && nextUpdate} />
      }

      {hasLocation && isLinear &&
        <LocationRail
          startLines={pointLines(start, roadsDiffer)}
          endLines={pointLines(end, roadsDiffer)}
          km={routeKm(lengthKm, liveMetres, displayed.geometry)} />
      }

      {hasLocation && !isLinear && <LocationCard lines={pointLines(start)} />}

      <ImpactCards displayed={displayed} conditions={conditions} showNone={isAreaEvent} />

      {(isAreaEvent || displayed.type === 'Planned event') && <InEffectCard displayed={displayed} />}

      {!isAreaEvent && displayed.restrictions.length > 0 &&
        <RestrictionsCard restrictions={displayed.restrictions} />
      }

      {(displayed.additional || displayed.external?.url) &&
        <AdditionalCard displayed={displayed} isRoadCondition={isRoadCondition} />
      }

      {!isChainup && <IvrCard ivr={ivr} />}

      {!isChainup &&
        <TimingCards
          event={event}
          displayed={displayed}
          status={status}
          lastUpdated={lastUpdated}
          nextUpdate={isActive && nextUpdate} />
      }
    </>
  );

  // Main component
  return (
    <section
      ref={ref}
      tabIndex={-1}
      aria-label={event.id ? `Event preview ${event.id}` : 'Event preview'} // two can be open
      onFocus={rememberOpener}
      onKeyDown={segments ? undefined : closeOnEscape}
      className={previewClass(event, theme, segments)}>

      <PreviewBar
        event={event}
        displayed={displayed}
        status={status}
        segments={segments}
        selectedSeg={selectedSeg}
        onSegment={setSelectedSeg}
        besideForm={besideForm}
        hasHistory={hasHistory}
        showHistory={showHistory}
        onHistory={(on) => setHistoryId(on ? event.id : null)}
        onClose={close} />

      <div className="event-preview-head">
        <img className="event-preview-icon" src={previewIcon(displayed, status)} alt="" />

        <div className="event-preview-heading">
          <strong>{previewTitle(event, displayed)}</strong>
          {cause && <span>{cause}</span>}
        </div>

        {!isChainup && !segments &&
          <button type="button" className="event-preview-close" aria-label="Close preview" onClick={close}>
            <FontAwesomeIcon icon={faXmark} aria-hidden="true" />
          </button>
        }
      </div>

      <div className="event-preview-scroll">
        <div className="event-preview-content">
          <PreviewHeading
            event={event}
            displayed={displayed}
            start={start}
            end={end}
            road={road}
            segment={segment}
            selectedSeg={selectedSeg} />

          {showHistory ? <History event={event} /> : body}
        </div>

        {displayed.id && hasEvent &&
          <div className="event-preview-ref">
            Reference ID: {displayed.id} v{displayed.version}
          </div>
        }
      </div>
    </section>
  );
}
