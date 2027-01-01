import * as turf from '@turf/turf';

import { getAliases } from '../shared/helpers';
import { SNAP_SOURCES, roadLabel } from './EditChainUp';

/* DBC22-7831: shared by the Map Setup page and its avalanche areas layer */

export const LOCKED_MESSAGE = 'Avalanche areas can not be changed with active control measures';
export const SAME_ROAD_MESSAGE = 'Both start and end pin must be on the same road';
export const NO_ROAD_MESSAGE = 'Avalanche area points must be on a road';
export const NO_SERVICE_AREA_MESSAGE = 'The start point must be in a service area';
export const NOT_MINISTRY_MESSAGE = 'Current location is not a valid Ministry road for avalanche areas';
export const LOOKUP_FAILED_MESSAGE = 'The road could not be checked. Try again.';
export const MIN_LENGTH_MESSAGE = 'Place the end point at least 300m from the start point';
export const DELETED_MESSAGE = 'This avalanche area has already been deleted';
export const HIDDEN_AREA_MESSAGE = 'An avalanche area already exists at this location. The filters hide it.';
export const MOVED_AREA_MESSAGE = 'This avalanche area has moved. The filters hide it now.';
export const LOOP_MESSAGE = 'The line turns back on itself; place the start and end points on the same side of the divided highway';

// worded as the server words it
export function midpointMessage(road) {
  const name = road ? road.replaceAll('Hwy ', 'Highway ') : 'the road';
  return `Midpoints must be on ${name} between the start and end points`;
}

// Midpoints must be at most this far from the route between start and end
export const MIDPOINT_TOLERANCE_METRES = 100;

// Start and end must be at least this far apart along the route
export const MIN_LENGTH_METRES = 300;

/* A route turns back when it passes this close to its start or end again, at
 * least MIN_LENGTH_METRES along it from that point: the router's U-turn at an
 * interchange when start and end are on opposite carriageways
 */
const TURN_BACK_METRES = 100;

/* Editor keys for the points of a saved area: 'start', 'mid1', ..., 'end'.
 * Keys are also pin actions ('set mid1'), so they never contain spaces.
 */
export function pointKey(index, count) {
  if (index === 0) { return 'start'; }
  if (index === count - 1) { return 'end'; }
  return `mid${index}`;
}

export const isMidpoint = (key) => key !== 'start' && key !== 'end';

// a point's name until it is given one; `number` counts midpoints along the route
export function pointTitle(key, number) {
  if (key === 'start') { return 'Start'; }
  if (key === 'end') { return 'End'; }
  return `Mid point ${number}`;
}

// alert updater that drops a toast, unless it offers Undo
export const withoutToast = (alert) => (alert?.undoHandler ? alert : null);

function isUsableReference(reference) {
  return reference?.phrase &&
    !reference.isError &&
    reference.name !== 'error' &&
    !String(reference.id || '').endsWith('-error');
}

/* The reference locations shown for a point: the two nearest on its road and
 * the nearest town, from those saved with it or else the candidates found
 * while placing its pin
 */
export function getReferences(location) {
  const references = (location?.nearby?.length ? location.nearby : (location?.candidates || []))
    .filter(isUsableReference)
    .sort((a, b) => a.distance - b.distance);

  const onRoad = references.filter((reference) => SNAP_SOURCES.has(reference.source)).slice(0, 2);
  const town = references.find((reference) => reference.source === 'bcgnws');
  return town ? [...onRoad, town] : onRoad;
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
  return roadLabel({ name: location.name, alias: getAliases(location)[0] });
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

/* Whether a turf line string comes back past its own start or end, as a
 * route between opposite carriageways of a divided highway does
 */
export function turnsBack(line) {
  const options = { units: 'meters' };
  const length = turf.length(line, options);
  if (length <= MIN_LENGTH_METRES) { return false; }

  const coordinates = line.geometry.coordinates;
  const beyondStart = turf.lineSliceAlong(line, MIN_LENGTH_METRES, length, options);
  const beforeEnd = turf.lineSliceAlong(line, 0, length - MIN_LENGTH_METRES, options);
  return turf.pointToLineDistance(coordinates[0], beyondStart, options) < TURN_BACK_METRES ||
    turf.pointToLineDistance(coordinates.at(-1), beforeEnd, options) < TURN_BACK_METRES;
}

/* Check points, lng/lat in order from start to end, against a route: start
 * and end at least 300m apart along it, the route not turning back on
 * itself, and every point on it in order.  Returns the message for the first
 * rule broken, or null.  `road` is the points' road name.
 */
export function routeProblem(points, route, road) {
  const line = turf.lineString(route);
  const positions = points.map((coords) => positionOnRoute(coords, line));

  if (positions[positions.length - 1] - positions[0] < MIN_LENGTH_METRES) {
    return MIN_LENGTH_MESSAGE;
  }
  if (turnsBack(line)) { return LOOP_MESSAGE; }

  const inOrder = positions.every((position, ii) => ii === 0 || positions[ii - 1] < position);
  const onRoute = points.slice(1, -1).every((coords) => (
    distanceFromRoute(coords, route) <= MIDPOINT_TOLERANCE_METRES
  ));
  return inOrder && onRoute ? null : midpointMessage(road);
}

/* The shorter of two router answers, from Promise.allSettled on a route from
 * A to B and one from B to A, as lng/lat running from A to B.  Empty when
 * neither has a line.  Throws when a request that failed leaves no line, or
 * only one that turns back, which the failed one might not have.
 */
export function shorterRoute([forward, backward]) {
  const line = (result) => (
    result.status === 'fulfilled' && result.value?.route?.length > 1 ? result.value.route : null
  );
  const there = line(forward);
  const back = line(backward) && [...line(backward)].reverse();

  const failed = [forward, backward].find((result) => result.status === 'rejected');
  if (!there && !back) {
    if (failed) { throw failed.reason; }
    return [];
  }
  if (!there || !back) {
    const only = there || back;
    if (failed && turnsBack(turf.lineString(only))) { throw failed.reason; }
    return only;
  }

  const length = (route) => turf.length(turf.lineString(route));
  return length(back) < length(there) ? back : there;
}

/* Order the editor's points along the route: start, midpoints, end */
export function orderPoints(editor, route) {
  const line = turf.lineString(route);
  const position = (key) => positionOnRoute(editor.points[key].location.coords, line);

  const midpoints = editor.order.filter(isMidpoint).filter((key) => editor.points[key]?.location?.coords);
  midpoints.sort((a, b) => position(a) - position(b));
  return ['start', ...midpoints, 'end'];
}
