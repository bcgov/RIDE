import * as turf from '@turf/turf';

import { roadLabel } from './EditChainUp';

/* DBC22-7831: shared by the Map Setup page and its avalanche areas layer */

export const LOCKED_MESSAGE = 'Avalanche areas can not be changed with active control measures';
export const SAME_ROAD_MESSAGE = 'Both start and end pin must be on the same road';
export const NO_ROAD_MESSAGE = 'Avalanche area points must be on a road';
export const MIDPOINT_MESSAGE = 'Midpoints must be on the road between the start and end points';
export const LOOKUP_FAILED_MESSAGE = 'The road could not be checked. Try again.';
export const MIN_LENGTH_MESSAGE = 'Place the end point at least 300m from the start point';

// Midpoints must be at most this far from the route between start and end
export const MIDPOINT_TOLERANCE_METRES = 100;

// Start and end must be at least this far apart along the route
export const MIN_LENGTH_METRES = 300;

const DEFAULT_NAMES = { start: 'Start point', end: 'End point' };

/* Editor keys for the points of a saved area: 'start', 'mid1', ..., 'end'.
 * Keys are also pin actions ('set mid1'), so they never contain spaces.
 */
export function pointKey(index, count) {
  if (index === 0) { return 'start'; }
  if (index === count - 1) { return 'end'; }
  return `mid${index}`;
}

export const isMidpoint = (key) => key !== 'start' && key !== 'end';

function isUsableReference(reference) {
  return reference?.phrase &&
    !reference.isError &&
    reference.name !== 'error' &&
    !String(reference.id || '').endsWith('-error');
}

/* The reference locations shown for a point: those saved with it, or the
 * nearest candidates found while placing its pin
 */
export function getReferences(location, count = 3) {
  const references = location?.nearby?.length ? location.nearby : (location?.candidates || []);
  return references.filter(isUsableReference).slice(0, count);
}

/* True while a road, route or reference location lookup for the editor runs.
 * A location's `pending` holds its reference location lookups still running.
 */
export function isLookingUp(editor) {
  return Object.values(editor.lookups).some(Boolean) || Object.values(editor.points).some((point) => (
    point.location?.pending instanceof Set && point.location.pending.size > 0
  ));
}

export function getRoadName(location) {
  // nothing until the road is known
  if (!location?.name) { return ''; }
  return roadLabel(location);
}

// `finding` while the pin's road is looked up
export function pointTooltip(key, point, finding = false) {
  const location = point.location || {};
  const lines = [point.name?.trim() || DEFAULT_NAMES[key] || 'Midpoint'];

  if (finding) {
    lines.push('• Finding road...');
  } else if (getRoadName(location)) {
    lines.push(`• ${getRoadName(location)}`);
  }

  if (point.description?.trim()) {
    lines.push(`• ${point.description.trim()}`);
  } else {
    getReferences(location).forEach((reference) => lines.push(`• ${reference.phrase}`));
  }

  return lines.join('\n');
}

/* `coords` and `route` are lng/lat */
export function distanceFromRoute(coords, route) {
  return turf.pointToLineDistance(turf.point(coords), turf.lineString(route), { units: 'meters' });
}

/* Distance in metres along the route to the nearest point on it.  `coords`
 * is lng/lat, and `line` a turf line string.
 */
export function positionOnRoute(coords, line) {
  return turf.nearestPointOnLine(line, turf.point(coords), { units: 'meters' }).properties.location;
}

/* Check points, lng/lat in order from start to end, against a route: start
 * and end at least 300m apart along it, and every point on it in order.
 * Returns the message for the first rule broken, or null.
 */
export function routeProblem(points, route) {
  const line = turf.lineString(route);
  const positions = points.map((coords) => positionOnRoute(coords, line));

  if (positions[positions.length - 1] - positions[0] < MIN_LENGTH_METRES) {
    return MIN_LENGTH_MESSAGE;
  }

  const inOrder = positions.every((position, ii) => ii === 0 || positions[ii - 1] < position);
  const onRoute = points.slice(1, -1).every((coords) => (
    distanceFromRoute(coords, route) <= MIDPOINT_TOLERANCE_METRES
  ));
  return inOrder && onRoute ? null : MIDPOINT_MESSAGE;
}

/* Order the editor's points along the route: start, midpoints, end */
export function orderPoints(editor, route) {
  const position = (key) => turf.nearestPointOnLine(
    turf.lineString(route),
    turf.point(editor.points[key].location.coords),
    { units: 'meters' },
  ).properties.location;

  const midpoints = editor.order.filter(isMidpoint).filter((key) => editor.points[key]?.location?.coords);
  midpoints.sort((a, b) => position(a) - position(b));
  return ['start', ...midpoints, 'end'];
}
