// React
import { Fragment } from 'react';
import { createPortal } from 'react-dom';

// External imports
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import { faCircleDot, faLocationDot, faLock } from '@fortawesome/pro-solid-svg-icons';

// Internal imports
import Spinner from '../components/shared/spinner';

// Styling
import './MapCallout.scss';

const MARKER = [-16, -16, 16, 16]; // around the point, at a marker's largest
const BESIDE = 11; // from the marker to the side of the card
const ABOVE = 3; // and to its bottom, or its top when it is below
const EDGE = 8; // kept clear of the map's edge
const LINE = 8; // and of a line on the map
const GAP = 8; // between two cards
const STEP = 12; // between the heights tried beside the marker

// This many square pixels of another card or control weigh as much as one pixel of line: cards
// that hide each other are worse than a little line under one
const CARD_WEIGHT = 40;

// What can lie over the map and hide a card. The Filters panel doesn't once it closes
const COVERS = '.context-menu.open, .road-data-panel, .map-filters-open, .map-filters:not([data-closed])';
// and the page's message, which is over the map too
const MESSAGES = '.alerts > .alert:not(.hidden)';

const clamp = (value, min, max) => Math.max(min, Math.min(value, max));

// The area two boxes share; a box is [left, top, right, bottom]
function getOverlap(a, b) {
  const width = Math.min(a[2], b[2]) - Math.max(a[0], b[0]);
  const height = Math.min(a[3], b[3]) - Math.max(a[1], b[1]);
  return width > 0 && height > 0 ? width * height : 0;
}

// Whether a circle [x, y, radius] reaches into a box
function isCircleInBox([x, y, radius], [left, top, right, bottom]) {
  return Math.hypot(x - clamp(x, left, right), y - clamp(y, top, bottom)) < radius;
}

// The length of the segment from a to b inside a box
function getLengthInBox([ax, ay], [bx, by], [left, top, right, bottom]) {
  const dx = bx - ax;
  const dy = by - ay;
  let from = 0;
  let to = 1;
  const sides = [[-dx, ax - left], [dx, right - ax], [-dy, ay - top], [dy, bottom - ay]];
  for (const [p, q] of sides) {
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

function getLineInBox(pixels, [left, top, right, bottom]) {
  const box = [left - LINE, top - LINE, right + LINE, bottom + LINE];
  return pixels.slice(1).reduce((sum, end, i) => sum + getLengthInBox(pixels[i], end, box), 0);
}

// Boxes on the page as boxes on the map
function getMapBoxes(map, boxes) {
  const { left, top } = map.getTargetElement().getBoundingClientRect();
  return boxes.map((box) => [box.left - left, box.top - top, box.right - left, box.bottom - top]);
}

function getCovers(map) {
  const covers = [...map.getTargetElement().querySelectorAll(COVERS)];
  return getMapBoxes(map, covers.map((el) => el.getBoundingClientRect()));
}

// Where a message ends up, without the motion it comes in with
function getMessages(map) {
  return getMapBoxes(map, [...document.querySelectorAll(MESSAGES)].map((el) => {
    const parent = el.parentElement.getBoundingClientRect();
    return new DOMRect(parent.left + el.offsetLeft, parent.top + el.offsetTop, el.offsetWidth, el.offsetHeight);
  }));
}

// The tops that lift a card just clear of a message its usual place above the marker reaches
function getLiftedTops(messages, above, height) {
  return messages.map(([, top]) => top - EDGE - height).filter((top) => top < above);
}

const sum = (items, getValue) => items.reduce((total, item) => total + getValue(item), 0);

// Whether cost a is under cost b. A cost is a list, its first number the most important
function isLess(a, b) {
  const index = a.findIndex((value, i) => value !== b[i]);
  return index >= 0 && a[index] < b[index];
}

// Puts the overlay above and right of the marker at the coordinate, or on another side where
// less of it would be off the map or covered. No coordinate hides it. To place it again as
// the map moves or its content changes, call this with its own position.
// Options:
//   marker: the box of the marker around its point, in pixels
//   getAvoided: called for what the card should not lie on, all in pixels on the map: `points`
//     as [x, y, radius], then `lines`, each a list of [x, y], and the `boxes` of other cards
// Returns the card's box, or nothing when its point is off the map
export function placeCallout(map, overlay, coordinate, { marker = MARKER, getAvoided } = {}) {
  overlay.setPosition(coordinate);

  const pixel = coordinate && map.getPixelFromCoordinate(coordinate);
  const size = map.getSize();
  if (!pixel || !size) { return null; }

  // measured once shown
  const el = overlay.getElement();
  const { offsetWidth: width, offsetHeight: height } = el;
  const [x, y] = pixel;
  const maxLeft = size[0] - width - EDGE;
  const maxTop = size[1] - height - EDGE;
  const getBox = ([left, top]) => [left, top, left + width, top + height];

  const right = x + marker[2] + BESIDE;
  const left = x + marker[0] - BESIDE - width;
  const above = y + marker[1] - ABOVE - height;
  const below = y + marker[3] + ABOVE;
  const level = clamp(y - height / 2, EDGE, maxTop);
  const places = [[right, above], [left, above], [right, below], [left, below], [right, level], [left, level]];

  const isOnMap = x >= 0 && x <= size[0] && y >= 0 && y <= size[1];
  let place = places[0];
  if (isOnMap) {
    const view = [EDGE, EDGE, size[0] - EDGE, size[1] - EDGE];
    const messages = getMessages(map);
    const covers = [...getCovers(map), ...messages];
    const { points = [], lines = [], boxes = [] } = getAvoided?.() || {};
    const spaced = boxes.map((box) => [box[0] - GAP, box[1] - GAP, box[2] + GAP, box[3] + GAP]);
    const others = getAvoided ? [...spaced, ...covers] : [];

    // More to choose from between pins and lines: centred, from or to the point, and as a last
    // resort at any height beside it, up to two cards further off, for pins too close together
    // for the rest
    let near;
    if (getAvoided) {
      const lefts = [x - width / 2, x + marker[0], x + marker[2] - width];
      places.push(...lefts.flatMap((from) => [[from, above], [from, below]]));
      near = places.length;
      const reach = 2 * (height + GAP);
      for (let top = above - reach; top <= below + reach; top += STEP) {
        places.push([right, top], [left, top]);
      }
    } else {
      places.push(...getLiftedTops(messages, above, height).flatMap((top) => [[right, top], [left, top]]));
      near = places.length;
    }

    let least = null;
    places.forEach((corner, i) => {
      const moved = [clamp(corner[0], EDGE, Math.max(EDGE, maxLeft)), clamp(corner[1], EDGE, Math.max(EDGE, maxTop))];
      const box = getBox(moved);
      const hidden = width * height - getOverlap(getBox(corner), view) + sum(covers, (cover) => getOverlap(getBox(corner), cover));
      const cost = [
        points.filter((point) => isCircleInBox(point, box)).length,
        Math.round(sum(lines, (line) => getLineInBox(line, box)) + sum(others, (other) => getOverlap(box, other)) / CARD_WEIGHT),
        i < near ? 0 : Math.round(Math.abs(moved[1] + height / 2 - y)),
        Math.round(hidden),
      ];
      if (!least || isLess(cost, least)) {
        least = cost;
        place = moved;
      }
    });
  }

  const offset = [place[0] - x, place[1] - y];
  overlay.setOffset(offset);
  // it grows from the corner at the marker
  el.style.transformOrigin = `${clamp(-offset[0], 0, width)}px ${clamp(-offset[1], 0, height)}px`;
  return isOnMap ? getBox(place) : null;
}

// The marker of an avalanche area: a short bar in the colour of its line
export function AreaMarker() {
  return <span className='area-marker' />;
}

// The marker of a point of an avalanche area, as its pin: the start and end icons, or the
// number of a midpoint on a dot
export function PointMarker({ pointKey, number }) {
  if (pointKey === 'start') {
    return <FontAwesomeIcon className='point-marker start' icon={faCircleDot} aria-hidden='true' />;
  }
  if (pointKey === 'end') {
    return <FontAwesomeIcon className='point-marker end' icon={faLocationDot} aria-hidden='true' />;
  }
  return <span className='point-marker mid' aria-hidden='true'>{number}</span>;
}

// White card in a map overlay of the class mapsetup-callout: a bold title, then label and
// value rows or plain lines.
// Props:
//   overlay: the OpenLayers overlay
//   title
//   marker, subtitle: before the title, and under it
//   status: a grey chip with a lock, over the title
//   rows: [{ label, value, chip }]; chip shows the value as a grey chip
//   description: a text of any length
//   lines: texts, each in full
//   loading: a spinner in place of it all
export default function MapCallout({
  overlay, title, marker, subtitle, status, rows = [], description, lines = [], loading,
}) {
  return createPortal(
    loading ? <Spinner size='sm' label='' /> : <>
      { status &&
        <span className='status'>
          <FontAwesomeIcon icon={faLock} aria-hidden='true' />
          {status}
        </span>
      }

      <div className='heading'>
        { marker && <span className='marker'>{marker}</span> }
        <div className='name'>
          <strong className='title'>{title}</strong>
          { subtitle && <span className='sub'>{subtitle}</span> }
        </div>
      </div>

      { (rows.length > 0 || description || lines.length > 0) && <hr /> }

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

      { description && <p className='description'>{description}</p> }

      { lines.length > 0 &&
        <ul className='lines'>
          {lines.map((line) => <li key={line}>{line}</li>)}
        </ul>
      }
    </>,
    overlay.getElement()
  );
}
