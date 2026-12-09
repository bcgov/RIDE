// React
import { Fragment } from 'react';
import { createPortal } from 'react-dom';

// Internal imports
import Spinner from '../components/shared/spinner';

// Styling
import './MapCallout.scss';

const GAP = 20; // between the point and the card
const TITLE = 23; // the point sits level with the title
const EDGE = 8; // kept clear of the map edge

// Puts the overlay beside the coordinate, on the given side unless there is no
// room there, and inside the map top to bottom while the point is on it; no
// coordinate hides it. The side is kept on the overlay, so callers can re-place it
export function placeCallout(map, overlay, coordinate, side = 'right') {
  overlay.calloutSide = side;
  overlay.setPosition(coordinate);

  const pixel = coordinate && map.getPixelFromCoordinate(coordinate);
  const size = map.getSize();
  if (!pixel || !size) { return; }

  // measured once shown
  const el = overlay.getElement();
  const fits = {
    right: pixel[0] + GAP + el.offsetWidth <= size[0] - EDGE,
    left: pixel[0] - GAP - el.offsetWidth >= EDGE,
  };
  // the asked side, else the other side, else whichever has more room
  let right = side === 'right';
  if (!fits[side]) {
    const otherFits = right ? fits.left : fits.right;
    right = otherFits ? !right : pixel[0] < size[0] / 2;
  }
  const onMap = pixel[1] >= 0 && pixel[1] <= size[1];
  const top = onMap ? Math.max(EDGE, Math.min(pixel[1] - TITLE, size[1] - el.offsetHeight - EDGE)) - pixel[1] : -TITLE;

  overlay.setPositioning(right ? 'top-left' : 'top-right');
  overlay.setOffset([right ? GAP : -GAP, top]);
  el.style.transformOrigin = `${right ? 'left' : 'right'} ${-top}px`;
}

// White card in the page's map overlay: bold title, then label / value rows or
// plain lines. rows: [{ label, value, chip }], chip shows the value as a grey chip
export default function MapCallout({ overlay, title, rows = [], lines = [], loading = false }) {
  return createPortal(
    loading ? <Spinner size='sm' label='' /> : <>
      <strong className='title'>{title}</strong>

      { (rows.length > 0 || lines.length > 0) && <hr /> }

      { rows.length > 0 &&
        <dl className='rows'>
          {rows.map(({ label, value, chip }) => (
            <Fragment key={label}>
              <dt>{label}</dt>
              <dd>{chip ? <span className='chip'>{value}</span> : value}</dd>
            </Fragment>
          ))}
        </dl>
      }

      { lines.length > 0 &&
        <ul className='lines'>
          {[...new Set(lines)].map((line) => <li key={line}>{line}</li>)}
        </ul>
      }
    </>,
    overlay.getElement()
  );
}
