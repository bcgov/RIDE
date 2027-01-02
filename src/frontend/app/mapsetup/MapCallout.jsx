// React
import { Fragment } from 'react';
import { createPortal } from 'react-dom';

// Internal imports
import Spinner from '../components/shared/spinner';

// Styling
import './MapCallout.scss';

const MARKER = 16; // half of a marker, at its largest
const BESIDE = MARKER + 11; // from the point to the side of the card
const ABOVE = MARKER + 3; // and to its bottom, or its top when it is below
const EDGE = 8; // kept clear of the map's edge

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

// Puts the overlay above and right of the marker at the coordinate, or on another side where
// less of it would be off the map or covered. No coordinate hides it. To place it again as
// the map moves or its content changes, call this with its own position
export function placeCallout(map, overlay, coordinate) {
  overlay.setPosition(coordinate);

  const pixel = coordinate && map.getPixelFromCoordinate(coordinate);
  const size = map.getSize();
  if (!pixel || !size) { return; }

  // measured once shown
  const el = overlay.getElement();
  const { offsetWidth: width, offsetHeight: height } = el;
  const [x, y] = pixel;
  const maxLeft = size[0] - width - EDGE;
  const maxTop = size[1] - height - EDGE;

  const right = x + BESIDE;
  const left = x - BESIDE - width;
  const above = y - ABOVE - height;
  const below = y + ABOVE;
  const level = clamp(y - height / 2, EDGE, maxTop);
  const places = [[right, above], [left, above], [right, below], [left, below], [right, level], [left, level]];

  const isOnMap = x >= 0 && x <= size[0] && y >= 0 && y <= size[1];
  let place = places[0];
  if (isOnMap) {
    const view = [EDGE, EDGE, size[0] - EDGE, size[1] - EDGE];
    const messages = getMessages(map);
    const covers = [...getCovers(map), ...messages];
    places.push(...getLiftedTops(messages, above, height).flatMap((top) => [[right, top], [left, top]]));
    const seen = places.map((corner) => {
      const box = [...corner, corner[0] + width, corner[1] + height];
      return Math.round(covers.reduce((area, cover) => area - getOverlap(box, cover), getOverlap(box, view)));
    });
    const [bestLeft, bestTop] = places[seen.indexOf(Math.max(...seen))];
    place = [clamp(bestLeft, EDGE, Math.max(EDGE, maxLeft)), clamp(bestTop, EDGE, Math.max(EDGE, maxTop))];
  }

  const offset = [place[0] - x, place[1] - y];
  overlay.setOffset(offset);
  // it grows from the corner at the marker
  el.style.transformOrigin = `${clamp(-offset[0], 0, width)}px ${clamp(-offset[1], 0, height)}px`;
}

// White card in a map overlay of the class mapsetup-callout: a bold title, then label and
// value rows or plain lines.
// Props:
//   overlay: the OpenLayers overlay
//   title
//   rows: [{ label, value, chip }]; chip shows the value as a grey chip
//   lines: texts, each in full
//   loading: a spinner in place of it all
export default function MapCallout({ overlay, title, rows = [], lines = [], loading }) {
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
          {lines.map((line) => <li key={line}>{line}</li>)}
        </ul>
      }
    </>,
    overlay.getElement()
  );
}
