// Redux
import { useSelector } from 'react-redux';

// Internal imports
import { selectServiceAreaById } from '../slices/serviceAreas';
import { getNearby } from './listHelpers';

// Styling
import './EventCardLocation.scss';

// A point's lines: its first nearby place, else its road, then the next place or other text
function getPointLines(point) {
  const lines = getNearby(point).map((nearby) => nearby.phrase);
  if (point?.other && point.useOther) { lines.push(point.other); }
  return { reference: lines[0] || point?.name, detail: lines[1] };
}

function Point({ label, reference, detail }) {
  return (
    <div className="event-card-point">
      <div className="event-card-point-label">{label}</div>
      <div className="event-card-point-reference">{reference}</div>
      {detail &&
        <div className="event-card-point-detail">{detail}</div>
      }
    </div>
  );
}

/** Road, reference lines, ID and service area for event list cards (Active, Awaiting approval). */
export function EventCardLocation({ event }) {
  /* Hooks */
  // Selectors
  const area = useSelector((state) =>
    selectServiceAreaById(state, event.service_area),
  );

  /* Helpers */
  const { start, end } = event.location;
  const alias = start?.useAlias && start.alias;
  const name = start?.name || event.chainup?.name || '';
  const road = alias ? `${name} (${alias})` : name;

  const startLines = getPointLines(start);
  const endLines = getPointLines(end);
  const hasReference = startLines.reference !== start?.name || endLines.reference !== end?.name;
  const isLine = hasReference && endLines.reference &&
    endLines.reference.toLowerCase() !== startLines.reference?.toLowerCase();

  /* Rendering */
  // Main Component
  return (
    <>
      <div className="event-card-place">
        {hasReference
          ? <>
              <div className="event-card-road">{road}</div>

              <div className="event-card-points">
                <Point label={isLine ? 'Starts' : 'Location'} {...startLines} />
                {isLine && <Point label="Ends" {...endLines} />}
              </div>
            </>

          : <Point label="Location" reference={road} />
        }
      </div>

      <div className="event-card-meta">
        <span>{event.id} v{event.version}</span>
        {area && <span className="event-card-area">{area.name} ({area.sortingOrder})</span>}
      </div>
    </>
  );
}
