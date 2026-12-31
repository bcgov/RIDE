// React
import { useId } from 'react';

// External imports
import { formatDistanceStrict } from 'date-fns';
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import {
  faAlarmExclamation, faChevronRight, faCircleExclamation as faCircleExclamationOutline,
  faClock, faPenToSquare, faTimer
} from '@fortawesome/pro-regular-svg-icons';
import {
  faCircleExclamation, faCircleHalfStroke, faCircleQuarterStroke, faCircleThreeQuartersStroke
} from '@fortawesome/pro-solid-svg-icons';

// Internal imports
import IconButton from '../components/shared/IconButton';
import { ONE_DAY_MS, ONE_HOUR_MS } from '../shared';
import { EventCardLocation } from './EventCardLocation';
import { getCardIcon } from './icons';
import { PHRASES_LOOKUP } from './references';

// Styling
import './EventCard.scss';

const STATUSES = {
  overdue: { text: 'Overdue', icon: faAlarmExclamation },
  ending: { text: 'Ending soon', icon: faTimer },
  next: { text: 'Next update', icon: faClock },
  none: { text: 'No next update', icon: faClock },
};

const PILL_ICONS = {
  overdue: faCircleExclamation,
  minutes: faCircleThreeQuartersStroke,
  hours: faCircleHalfStroke,
  days: faCircleQuarterStroke,
};

/* The pill goes by the status: overdue has its own, an event that is ending always
 * has the minutes one, and a next update has the one for the time that is left.
 */
function getPillType({ timingStatus, delta }) {
  if (timingStatus === 'overdue') { return 'overdue'; }
  if (timingStatus === 'ending' || delta < ONE_HOUR_MS) { return 'minutes'; }
  return delta < ONE_DAY_MS ? 'hours' : 'days';
}

// label: what the time is to, for screen readers, where the card doesn't say
function TimePill({ event, id, label }) {
  const pillType = getPillType(event);

  return (
    <span id={id} className={`event-card-pill event-card-pill--${pillType}`}>
      <FontAwesomeIcon icon={PILL_ICONS[pillType]} aria-hidden="true" />
      {label && <span className="sr-only">{label}</span>}
      {formatDistanceStrict(event.delta, 0)}
    </span>
  );
}

// The type of the event, and the situation or road condition under it
function getHeading(event) {
  if (['Road condition', 'ROAD_CONDITION'].includes(event.type)) {
    return { title: 'Road condition', situation: event.conditions?.[0]?.label };
  }
  if (event.type === 'CHAIN_UP') { return { title: 'Chain-up' }; }
  return {
    title: `${event.details.severity} ${event.type.toLowerCase()}`,
    situation: PHRASES_LOOKUP[event.details.situation],
  };
}

// Card of an event in the Active and Awaiting approval lists.
// Props:
//   event: with its delta and timingStatus (see withTiming)
//   request: what approval is asked for, in place of the status
//   selected: it is the one open in the preview
//   onOpen: called when the card is clicked, with whether that was done with the keyboard
//   onClose: called when Escape is pressed on the card of the selected event
//   onEdit, onReview: show the Edit and the Review button
export default function EventCard(props) {
  /* Setup */
  // Props
  const { event, request, selected, onOpen, onClose, onEdit, onReview } = props;

  const status = STATUSES[event.timingStatus];
  const { title, situation } = getHeading(event);
  const hasDue = event.timingStatus !== 'none';

  /* Hooks */
  // For screen readers the button is named after all the card says
  const id = useId();
  const nameIds = [
    'title', situation && 'situation', 'status', hasDue && 'due', 'place', 'meta',
  ].filter(Boolean).map((part) => `${id}-${part}`).join(' ');

  /* Rendering */
  // Main Component
  return (
    <li>
      {/* Takes the clicks of all that is in it; the button below is the control. A click made
        * with a key has no count */}
      <div
        className={`event-card ${selected ? 'selected' : ''}`}
        role="none"
        onClick={(e) => onOpen(e.detail === 0)}
        onKeyDown={(e) => {
          if (e.key === 'Escape' && selected && !e.defaultPrevented) { onClose(); }
        }}>
        <div className="event-card-head">
          <span
            id={`${id}-status`}
            className={`event-card-status event-card-status--${request ? 'request' : event.timingStatus}`}>
            <FontAwesomeIcon icon={request ? faCircleExclamationOutline : status.icon} aria-hidden="true" />
            {request || status.text}
          </span>

          {hasDue &&
            <TimePill event={event} id={`${id}-due`} label={request && status.text} />
          }

          {onEdit &&
            <IconButton
              icon={faPenToSquare}
              label={`Edit ${event.id}`}
              tooltip="Edit"
              variant="flyout"
              className="event-card-edit"
              data-id={event.id}
              onClick={(e) => {
                e.stopPropagation();
                onEdit();
              }} />
          }
        </div>

        <div className="event-card-title">
          <div className="event-card-text">
            {/* Its click goes on to the card, for keyboard users */}
            <button
              type="button"
              id={`${id}-title`}
              className="event-card-open"
              aria-labelledby={nameIds}
              aria-current={selected || undefined}>
              {title}
            </button>

            {situation &&
              <div id={`${id}-situation`} className="event-card-situation">{situation}</div>
            }
          </div>

          <img className="event-card-icon" src={getCardIcon(event)} alt="" />
        </div>

        <EventCardLocation event={event} id={id} />

        {onReview &&
          <button
            type="button"
            className="event-card-review"
            data-id={event.id}
            aria-label={`Review ${event.id}`}
            onClick={(e) => {
              e.stopPropagation();
              onReview();
            }}>
            Review
            <FontAwesomeIcon icon={faChevronRight} aria-hidden="true" />
          </button>
        }
      </div>
    </li>
  );
}
