// React
import { Fragment, useLayoutEffect } from 'react';
import { createPortal } from 'react-dom';

// External imports
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faCircleDot, faLocationDot, faLock } from '@fortawesome/pro-solid-svg-icons';

// Internal imports
import { coordsMatch } from '../components/Map/helpers';
import Spinner from '../components/shared/spinner';

// Styling
import './MapCallout.scss';

const GAP = 20; // between the point and the card
const TITLE = 23; // the point sits level with the title
const EDGE = 8; // kept clear of the map edge
const MARGIN = 8; // lines kept this far outside the card
// square pixels of another card that weigh as one pixel of line: a card hiding
// another is worse than a little line under it
const CARD_WEIGHT = 40;

// The length of the segment a-b inside the box [left, top, right, bottom]
function lengthInBox([ ax, ay ], [ bx, by ], [ left, top, right, bottom ]) {
  const dx = bx - ax;
  const dy = by - ay;
  let from = 0;
  let to = 1;
  const sides = [[ -dx, ax - left ], [ dx, right - ax ], [ -dy, ay - top ], [ dy, bottom - ay ]];
  for (const [ p, q ] of sides) {
    if (p === 0) {
      if (q < 0) { return 0; }
    } else if (p < 0) {
      from = Math.max(from, q / p);
    } else {
      to = Math.min(to, q / p);
    }
  }
  return to > from ? (to - from) * Math.hypot(dx, dy) : 0;
}

// Whether a circle [x, y, radius] reaches into the box
function inBox([ x, y, radius ], [ left, top, right, bottom ]) {
  const dx = x - Math.max(left, Math.min(x, right));
  const dy = y - Math.max(top, Math.min(y, bottom));
  return Math.hypot(dx, dy) < radius;
}

function overlap(a, b) {
  const width = Math.min(a[2], b[2]) - Math.max(a[0], b[0]);
  const height = Math.min(a[3], b[3]) - Math.max(a[1], b[1]);
  return width > 0 && height > 0 ? width * height : 0;
}

// Lower is better, earlier entries first
function compare(a, b) {
  const index = a.findIndex((value, ii) => value !== b[ii]);
  return index < 0 ? 0 : a[index] - b[index];
}

/* The card's top left corner from the point: beside it, level with the title
 * or clear above or below it, then above or below it, centred or from or to it,
 * then a card further above or below, for pins too close together for the rest
 */
function placements(width, height) {
  const right = GAP;
  const left = -GAP - width;
  const above = -GAP - height;
  const further = height + GAP;
  return [
    [ 'right', right, -TITLE ], [ 'left', left, -TITLE ],
    [ 'right-below', right, GAP ], [ 'left-below', left, GAP ],
    [ 'right-above', right, above ], [ 'left-above', left, above ],
    [ 'below', -width / 2, GAP ], [ 'above', -width / 2, above ],
    [ 'below-from', -TITLE, GAP ], [ 'below-to', TITLE - width, GAP ],
    [ 'above-from', -TITLE, above ], [ 'above-to', TITLE - width, above ],
    [ 'right-below-further', right, GAP + further ], [ 'left-below-further', left, GAP + further ],
    [ 'right-above-further', right, above - further ], [ 'left-above-further', left, above - further ],
  ];
}

/* The placement that covers least of what `avoid` gives: no pins, then the
 * least line and other cards, then the least moved to stay on the map.
 * The last placement is kept while it is as good.  Returns the card's box
 */
function placeClear(map, overlay, pixel, avoid) {
  const { lines = [], points = [], boxes = [] } = avoid();
  const [ mapWidth, mapHeight ] = map.getSize();
  const el = overlay.getElement();
  const width = el.offsetWidth;
  const height = el.offsetHeight;
  const within = (value, size, max) => Math.max(EDGE, Math.min(value, max - size - EDGE));

  const options = placements(width, height).map(([ name, x, y ]) => {
    const left = within(pixel[0] + x, width, mapWidth);
    const top = within(pixel[1] + y, height, mapHeight);
    const box = [ left, top, left + width, top + height ];
    const margin = [ left - MARGIN, top - MARGIN, box[2] + MARGIN, box[3] + MARGIN ];
    const line = lines.reduce((sum, pixels) => sum + pixels.slice(1).reduce(
      (length, end, ii) => length + lengthInBox(pixels[ii], end, margin), 0), 0);
    const covered = boxes.reduce((sum, other) => sum + overlap(box, other), 0);
    const score = [
      points.filter((point) => inBox(point, box)).length,
      Math.round(line + covered / CARD_WEIGHT),
      Math.round(Math.abs(left - pixel[0] - x) + Math.abs(top - pixel[1] - y)),
    ];
    return { name, box, score, offset: [ left - pixel[0], top - pixel[1] ] };
  });

  const best = options.reduce((chosen, option) => (compare(option.score, chosen.score) < 0 ? option : chosen), options[0]);
  const last = options.find((option) => option.name === overlay.calloutPlacement);
  const { name, box, offset } = last && compare(last.score, best.score) === 0 ? last : best;

  overlay.calloutPlacement = name;
  overlay.setPositioning('top-left');
  overlay.setOffset(offset);
  // the intro grows from the point
  el.style.transformOrigin = `${-offset[0]}px ${-offset[1]}px`;
  return box;
}

/* Puts the overlay beside the coordinate, on the given side unless there is no
 * room there, and inside the map top to bottom while the point is on it; no
 * coordinate hides it.  With `avoid`, a function giving pixel `lines`, `points`
 * as [x, y, radius] and other cards' `boxes`, a point on the map gets the
 * placement that keeps clearest of them, and its box is returned.  The side
 * and `avoid` are kept on the overlay, so callers can re-place it
 */
export function placeCallout(map, overlay, coordinate, side = 'right', avoid = undefined) {
  // a new point starts from the preferred placement again
  if (!coordinate || !overlay.calloutAt || !coordsMatch(coordinate, overlay.calloutAt)) {
    overlay.calloutPlacement = undefined;
  }
  overlay.calloutAt = coordinate;
  overlay.calloutSide = side;
  overlay.calloutAvoid = avoid;
  overlay.setPosition(coordinate);

  const pixel = coordinate && map.getPixelFromCoordinate(coordinate);
  const size = map.getSize();
  if (!pixel || !size) { return null; }

  const onMap = pixel[1] >= 0 && pixel[1] <= size[1];
  if (avoid && onMap && pixel[0] >= 0 && pixel[0] <= size[0]) {
    return placeClear(map, overlay, pixel, avoid);
  }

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
  const top = onMap ? Math.max(EDGE, Math.min(pixel[1] - TITLE, size[1] - el.offsetHeight - EDGE)) - pixel[1] : -TITLE;

  overlay.setPositioning(right ? 'top-left' : 'top-right');
  overlay.setOffset([right ? GAP : -GAP, top]);
  el.style.transformOrigin = `${right ? 'left' : 'right'} ${-top}px`;
  return null;
}

// An avalanche area's marker: a short bar in the area's colour
export function AreaMarker() {
  return <span className='area-marker' />;
}

// An avalanche area point's marker, drawn like its pin: the start and end
// icons, or a midpoint's number on a dot
export function PointMarker({ pointKey, number }) {
  if (pointKey === 'start') {
    return <FontAwesomeIcon className='point-marker start' icon={faCircleDot} />;
  }
  if (pointKey === 'end') {
    return <FontAwesomeIcon className='point-marker end' icon={faLocationDot} />;
  }
  return <span className='point-marker mid' aria-hidden='true'><span>{number}</span></span>;
}

/* White card in the page's map overlay: an optional status chip, a heading of
 * marker, bold title and subtitle, then label / value rows or plain lines.
 * rows: [{ label, value, chip }], chip shows the value as a grey chip.
 * `passive` lets the pointer through to the map, for a card shown on hover
 */
export default function MapCallout({
  overlay, title, subtitle, marker, chip, rows = [], lines = [], loading = false, passive = false,
}) {
  // OpenLayers wraps the overlay element, and sets the wrapper's pointer events
  useLayoutEffect(() => {
    if (!passive) { return; }

    const wrapper = overlay.getElement().parentElement;
    wrapper.style.pointerEvents = 'none';
    return () => { wrapper.style.pointerEvents = 'auto'; };
  }, [overlay, passive]);

  const name = <strong className='title'>{title}</strong>;

  return createPortal(
    loading ? <Spinner size='sm' label='' /> : <>
      { chip &&
        <span className='status'>
          <FontAwesomeIcon icon={faLock} />
          {chip}
        </span>
      }

      { marker || subtitle
        ? <div className='heading'>
            { marker && <span className='marker'>{marker}</span> }
            <div className='name'>
              {name}
              { subtitle && <span className='sub'>{subtitle}</span> }
            </div>
          </div>
        : name
      }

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
