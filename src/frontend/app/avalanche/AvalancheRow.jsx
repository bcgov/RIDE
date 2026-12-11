// Internal imports
import IconButton from '../components/shared/IconButton';
import { PHRASES_LOOKUP } from '../events/references';
import { isOverdue, nextUpdateOf, rowPlace, rowTags } from './helpers';
import When from './When';

// External imports
import { faArrowsRotate, faTrashCan } from '@fortawesome/pro-regular-svg-icons';

// Why Reconfirm is off: the server refuses events with a change or a clear awaiting approval
function reconfirmBlocked(event) {
  if (event.clearing_requested) { return 'Clear or reject the clear request first'; }
  if (event.awaiting_approval) { return 'Approve or reject the change awaiting approval first'; }
  return null;
}

// One active avalanche event in the table.
// Props:
//   event: the row from /api/avalanche-events
//   now: the time Overdue is checked against
//   onOpen: called with the event and the row element when the row is clicked, or Enter or
//     Space is pressed on it
//   current: its panel is open
//   busy: a reconfirm or clear of this row is under way
//   onReconfirm, onClear: called with the event; no buttons without them
export default function AvalancheRow(props) {
  /* Setup */
  // Props
  const { event, now, onOpen, current, busy, onReconfirm, onClear } = props;

  const tags = rowTags(event);
  const nextUpdate = nextUpdateOf(event);
  const blocked = reconfirmBlocked(event);

  /* Rendering */
  // Main Component
  return (
    <div
      className={`avalanche-grid avalanche-row ${onOpen ? 'avalanche-row--clickable' : ''} ${current ? 'avalanche-row--open' : ''}`}
      role="row"
      data-id={event.id}
      aria-current={current || undefined}
      tabIndex={onOpen ? 0 : undefined}
      onClick={onOpen && ((e) => onOpen(event, e.currentTarget))}
      onKeyDown={onOpen && ((e) => {
        if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
          e.preventDefault();
          onOpen(event, e.currentTarget);
        }
      })}>
      <div className="avalanche-cell" role="cell">
        <div className="avalanche-highway">
          {event.highway}

          {tags.length > 0 &&
            <span className="avalanche-tags">
              {tags.map((tag) => (
                <span key={tag.label} className={`avalanche-tag ${tag.pending ? 'avalanche-tag--pending' : ''}`}>
                  {tag.label}
                </span>
              ))}
            </span>
          }
        </div>

        <div className="avalanche-place">{rowPlace(event)}</div>
      </div>

      <div className="avalanche-cell" role="cell">
        <div className="avalanche-situation">{PHRASES_LOOKUP[event.details.situation]}</div>
        <div className="avalanche-type">{event.type}</div>
      </div>

      <div className="avalanche-cell" role="cell">
        <When date={event.first_reported?.date} user={event.first_reported?.user} />
      </div>

      <div className="avalanche-cell" role="cell">
        <When date={event.last_updated} user={event.last_updated_by} />
      </div>

      <div className="avalanche-cell" role="cell">
        {nextUpdate &&
          <When date={nextUpdate} overdue={isOverdue(event, now)} />
        }
      </div>

      {/* the buttons act on the row without opening it, even when disabled */}
      <div
        className="avalanche-cell avalanche-actions"
        role="cell"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => e.stopPropagation()}>
        {onReconfirm &&
          <IconButton
            icon={faArrowsRotate}
            label="Reconfirm event"
            tooltip={blocked || 'Reconfirm event'}
            disabled={!!blocked || busy}
            onClick={() => onReconfirm(event)} />
        }

        {onClear &&
          <IconButton
            icon={faTrashCan}
            label="Clear event"
            disabled={busy}
            onClick={() => onClear(event)} />
        }
      </div>
    </div>
  );
}
