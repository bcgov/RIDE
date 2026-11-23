import * as turf from '@turf/turf';

import { roadLabel } from './EditChainUp';

/* DBC22-7831: shared by the Map Setup page and its avalanche areas layer */

export const LOCKED_MESSAGE = 'Avalanche areas can not be changed with active control measures';
export const SAME_ROAD_MESSAGE = 'Both start and end pin must be on the same road';
export const NO_ROAD_MESSAGE = 'Avalanche area points must be on a road';
export const MIDPOINT_MESSAGE = 'Midpoints must be on the road between the start and end points';

// Midpoints must be at most this far from the route between start and end
export const MIDPOINT_TOLERANCE_METRES = 100;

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

/* True while a pin's road is being looked up.  `pending` is true until then,
 * and later holds the set of reference location lookups still running.
 */
export function isFindingRoad(location) {
  return location?.pending === true || location?.name === 'pending';
}

export function getRoadName(location) {
  // nothing until the road is known
  if (!location?.name || isFindingRoad(location)) { return ''; }
  return roadLabel(location);
}

export function pointTooltip(key, point) {
  const location = point.location || {};
  const lines = [point.name?.trim() || DEFAULT_NAMES[key] || 'Midpoint'];

  if (isFindingRoad(location)) {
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
