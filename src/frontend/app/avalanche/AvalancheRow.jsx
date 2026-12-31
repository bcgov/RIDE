// Internal imports
import DateUserCell from '../components/shared/DateUserCell';
import IconButton from '../components/shared/IconButton';
import StatusPill from '../components/shared/StatusPill';
import { PHRASES_LOOKUP } from '../events/references';
import { nextUpdateOf, reconfirmBlocked, rowPlace, rowTags } from './helpers';

// External imports
import { faArrowsRotate, faTrashCan } from '@fortawesome/pro-regular-svg-icons';

// One active avalanche event in the table.
// Props:
//   event: the row from /api/avalanche-events
//   current: its panel is open
//   busy: a reconfirm or clear of this row is under way
//   covered: a panel lies over its buttons, so Tab passes them
//   onOpen: called with the event and the row element when the row is clicked outside its
//     buttons, or Enter or Space is pressed on it
//   onReconfirm, onClear: called with the event
export default function AvalancheRow(props) {
  /* Setup */
  // Props
  const { event, current, busy, covered, onOpen, onReconfirm, onClear } = props;

  const tags = rowTags(event);
  const blocked = reconfirmBlocked(event);
  const name = `${event.highway}, ${rowPlace(event)}`;  // for screen readers, as each row has the same buttons

  /* Handlers */
  const onClick = (e) => {
    // The buttons act on the row without opening it, even when they are off. The second
    // press of a double click would close what the first one opened
    if (e.detail > 1 || e.target.closest('.avalanche-actions-cell')) { return; }
    onOpen(event, e.currentTarget);
  };

  // The second press of a double click would take the focus back from the form it opened
  const onMouseDown = (e) => {
    if (e.detail > 1) { e.preventDefault(); }
  };

  const onKeyDown = (e) => {
    if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
      e.preventDefault();
      if (!e.repeat) { onOpen(event, e.currentTarget); }
    }
  };

  /* Rendering */
  // Main Component
  return (
    <tr
      data-id={event.id}
      aria-current={current || undefined}
      tabIndex={0}
      onClick={onClick}
      onMouseDown={onMouseDown}
      onKeyDown={onKeyDown}>
      <td>
        <div className="ride-list-name avalanche-highway">
          {event.highway}

          {tags.length > 0 &&
            <span className="avalanche-tags">
              {tags.map(({ status, text }) => <StatusPill key={status} status={status}>{text}</StatusPill>)}
            </span>
          }
        </div>

        <div className="ride-list-reference">{rowPlace(event)}</div>
      </td>

      <td>
        <div className="ride-list-name ride-list-open-bold">{PHRASES_LOOKUP[event.details.situation]}</div>
        <div className="ride-list-reference avalanche-type">{event.type}</div>
      </td>

      <td><DateUserCell date={event.first_reported?.date} user={event.first_reported?.user} /></td>
      <td><DateUserCell date={event.last_updated} user={event.last_updated_by} /></td>
      <td><DateUserCell date={nextUpdateOf(event)} due /></td>

      <td className="avalanche-actions-cell">
        <div className="avalanche-actions">
          <IconButton
            variant="flyout"
            icon={faArrowsRotate}
            label={`Reconfirm event: ${name}`}
            tooltip={blocked || 'Reconfirm event'}
            disabled={!!blocked || busy}
            tabIndex={covered ? -1 : undefined}
            onClick={() => onReconfirm(event)} />

          <IconButton
            variant="flyout"
            icon={faTrashCan}
            label={`Clear event: ${name}`}
            tooltip="Clear event"
            disabled={busy}
            tabIndex={covered ? -1 : undefined}
            onClick={() => onClear(event)} />
        </div>
      </td>
    </tr>
  );
}
