// Redux
import { useSelector } from 'react-redux';

// Internal imports
import { getShownAlias } from '../shared/helpers';
import { selectServiceAreaById } from '../slices/serviceAreas';
import { getNearby } from './listHelpers';

// Styling
import './EventCardLocation.scss';

// A point's reference locations: its nearby places and other text, each once, else its road
function getReferences(point) {
  const lines = getNearby(point).map((nearby) => nearby.phrase);
  if (point?.other && point.useOther) { lines.push(point.other); }
  const references = [...new Set(lines)].filter(Boolean);
  return references.length ? references : [point?.name].filter(Boolean);
}

function Point({ label, references }) {
  return (
    <div className="event-card-point">
      <div className="event-card-point-label">{label}</div>
      {references.map((reference) => (
        <div key={reference} className="event-card-point-reference">{reference}</div>
      ))}
    </div>
  );
}

/** Road, reference lines, ID and service area for event list cards (Active, Awaiting approval).
 * The two parts have the ids `${id}-place` and `${id}-meta`.
 */
export function EventCardLocation({ event, id }) {
  /* Hooks */
  // Selectors
  const area = useSelector((state) =>
    selectServiceAreaById(state, event.service_area),
  );

  /* Helpers */
  const { start, end } = event.location;
  const alias = getShownAlias(start);
  const name = start?.name || event.chainup?.name || '';
  const road = alias ? `${name} (${alias})` : name;

  const starts = getReferences(start);
  const ends = getReferences(end);
  const hasReference = starts[0] !== start?.name || ends[0] !== end?.name;
  const isLine = hasReference && ends.length > 0 &&
    ends.join('\n').toLowerCase() !== starts.join('\n').toLowerCase();

  /* Rendering */
  // Main Component
  return (
    <>
      <div id={`${id}-place`} className="event-card-place">
        {hasReference
          ? <>
              <div className="event-card-road">{road}</div>

              <div className="event-card-points">
                <Point label={isLine ? 'Starts' : 'Location'} references={starts} />
                {isLine && <Point label="Ends" references={ends} />}
              </div>
            </>

          : <Point label="Location" references={[road]} />
        }
      </div>

      <div id={`${id}-meta`} className="event-card-meta">
        <span>{event.id} v{event.version}</span>
        {area && <span className="event-card-area">{area.name} ({area.sortingOrder})</span>}
      </div>
    </>
  );
}
