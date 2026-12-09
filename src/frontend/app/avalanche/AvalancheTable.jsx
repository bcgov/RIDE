// Internal imports
import AvalancheRow from './AvalancheRow';

// External imports
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faPlus } from '@fortawesome/pro-regular-svg-icons';

const COLUMNS = [
  'Active avalanche events',
  'Situation and type',
  'First reported',
  'Last updated',
  'Next update',
];

// Table card: the count and New buttons, then the rows.
// Props:
//   rows: the events the filters show, in order
//   filtered: whether a filter is set, for the empty message
//   now: the time Overdue is checked against
//   onNew: called with 'Planned event' or 'Incident' and the button; no New buttons without it
//   onOpen: called with the event and its row element when the row is clicked
//   selectedId: the id of the open row, whose panel is open
//   busyIds: ids of rows being reconfirmed or cleared
//   onReconfirm, onClear: row actions, called with the event
export default function AvalancheTable(props) {
  /* Setup */
  // Props
  const { rows, filtered, now, onNew, onOpen, selectedId, busyIds, onReconfirm, onClear } = props;

  /* Rendering */
  // Main Component
  return (
    <div className="avalanche-table">
      <div className="avalanche-toolbar">
        <span className="avalanche-count" role="status">
          {`${rows.length} active ${rows.length === 1 ? 'event' : 'events'}`}
        </span>

        {onNew &&
          <span className="avalanche-new">
            <button type="button" className="avalanche-new-btn" onClick={(e) => onNew('Planned event', e.currentTarget)}>
              <FontAwesomeIcon icon={faPlus} aria-hidden="true" />
              New planned event
            </button>

            <button type="button" className="avalanche-new-btn" onClick={(e) => onNew('Incident', e.currentTarget)}>
              <FontAwesomeIcon icon={faPlus} aria-hidden="true" />
              New incident
            </button>
          </span>
        }
      </div>

      <div className="avalanche-scroll" role="table" aria-label="Active avalanche events">
        <div className="avalanche-grid avalanche-header" role="row">
          {COLUMNS.map((column) => (
            <span key={column} role="columnheader">{column}</span>
          ))}

          <span role="columnheader">
            <span className="avalanche-sr-only">Actions</span>
          </span>
        </div>

        <div className="avalanche-rows" role="rowgroup">
          {rows.map((event) => (
            <AvalancheRow
              key={event.id}
              event={event}
              now={now}
              current={!!selectedId && event.id === selectedId}
              busy={!!busyIds?.includes(event.id)}
              onOpen={onOpen}
              onReconfirm={onReconfirm}
              onClear={onClear} />
          ))}

          {!rows.length &&
            <div className="avalanche-empty" role="row">
              <span role="cell">
                {filtered ? 'No active avalanche events match these filters.' : 'No active avalanche events'}
              </span>
            </div>
          }
        </div>
      </div>
    </div>
  );
}
