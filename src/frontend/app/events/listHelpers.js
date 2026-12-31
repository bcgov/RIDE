// React
import { useEffect, useState } from 'react';

// Internal imports
import { PHRASES_LOOKUP } from './references';

/* Which events are listed */

/* The events of the Active tab: published, active, with a time to act by, and in
 * one of the given service areas.
 */
export function getActiveEvents(events, serviceAreas) {
  return events.filter((event) => (
    serviceAreas?.includes(event.service_area) &&
    (event.timing.endTime || event.timing.nextUpdate || event.timing.startTime) &&
    event.status === 'Active' &&
    event.approved
  ));
}

/* Adds what the card and the sorting need to know about time: delta, the
 * milliseconds left until due (negative once overdue), and status:
 *   'overdue', 'ending' (no next update, but an end time), 'next' (a next update)
 *   or 'none' (until further notice, so nothing is due)
 */
export function withTiming(event, now) {
  const { nextUpdate, endTime } = event.timing;
  const due = nextUpdate || endTime;
  if (!due) { return { ...event, delta: Infinity, timingStatus: 'none' }; }

  const delta = new Date(due) - now;
  let timingStatus = nextUpdate ? 'next' : 'ending';
  if (delta < 0) { timingStatus = 'overdue'; }

  return { ...event, delta, timingStatus };
}

/* Searching and filtering */

// The nearby places kept for a point; older events can hold ones that were unticked
export function getNearby(point) {
  return (point?.nearby || []).filter((nearby) => nearby.include !== false);
}

/* Searches various event fields to find a match with term.
 *
 * Incrementally builds search fields so it can immediately return true on a
 * match, avoiding subsequent checking.
 */
function matchEvent(event, term) {
  term = term.toLowerCase();

  if (event.id.toLowerCase().includes(term)) { return true; }

  let roads = event?.location?.start?.name || '';
  roads += `;${event?.location?.end?.name || ''}`;
  roads += `;${event?.chainup?.name || ''}`;
  if (event?.location?.start?.alias && event?.location?.start?.useAlias) {
    roads += `;${event.location.start.alias}`;
  }
  if (event?.location?.end?.alias && event?.location?.end?.useAlias) {
    roads += `;${event.location.end.alias}`;
  }
  if (roads.toLowerCase().includes(term)) { return true; }

  let user = getAuthorName(event);
  user += `;${event?.user?.email || ''}`;
  if (user.toLowerCase().includes(term)) { return true; }

  let nearby = [...getNearby(event?.location?.start), ...getNearby(event?.location?.end)]
    .map((nearby) => nearby.phrase || nearby.name)
    .join(';');
  if (event?.location?.start?.other && event?.location?.start?.useOther) {
    nearby += `;${event.location.start.other}`;
  }
  if (event?.location?.end?.other && event?.location?.end?.useOther) {
    nearby += `;${event.location.end.other}`;
  }
  if (nearby.toLowerCase().includes(term)) { return true; }

  let phrases = PHRASES_LOOKUP[event?.details?.situation] || '';
  phrases += event?.details?.category || '';
  phrases += event?.impacts?.map((impact) => `;${impact.label}`) || '';
  phrases += event?.conditions?.map((condition) => `;${condition.label}`) || '';
  phrases += event?.restrictions?.map((restriction) => `;${restriction.label};${restriction.text}`) || '';
  return phrases.toLowerCase().includes(term);
}

// The number in a road's name: "5" for "Highway 5" or "Hwy 5", "37A" for "Highway 37A", and "6"
// for "Highway 6 EW", as events don't say which part of a highway they are on
function getRoadNumber(name) {
  return /^(?:highway|hwy) (\d+[a-z]?)\b/i.exec(name || '')?.[1].toUpperCase();
}

// "37N" and "37S" are parts of Highway 37, unlike "37A", which is another highway
const withoutDirection = (number) => number.replace(/[NSEW]$/, '');

// Every highway a point is on. A stretch with several has them as "1+97". A name with the part
// of the highway says more than the number, which never has it
function getHighways(point) {
  const named = getRoadNumber(point?.name) || '';
  const numbers = (point?.HIGHWAY_ROUTE_NUMBER || '').toUpperCase().split('+');
  return [named, ...numbers.filter((number) => number !== withoutDirection(named))].filter(Boolean);
}

// The point is on the road, by its name or the alias in use
function isOnRoad(point, name) {
  return name === point?.name?.toLowerCase() ||
    (point?.useAlias && name === point?.alias?.toLowerCase());
}

// road: { value, label }, a route's id and name
export function matchRoad(event, road) {
  const points = [event?.location?.start, event?.location?.end];
  const roadLabel = road?.label || '';

  const route = event.segment?.route || event.chainup?.route;
  if (route) { return route === road?.value; }

  const number = getRoadNumber(roadLabel);
  if (number) {
    // Without a part it can be on any part
    return points.some((point) => getHighways(point).some((on) => on === number || on === withoutDirection(number)));
  }

  const name = roadLabel.toLowerCase().replaceAll(/[^a-z ]*/g, '');
  return points.some((point) => isOnRoad(point, name));
}

const MIN_SEARCH_LENGTH = 3;

function isSearching(filters) {
  return filters.search.trim().length >= MIN_SEARCH_LENGTH;
}

export function isFiltering(filters) {
  return !!(filters.type || filters.area || filters.road || isSearching(filters));
}

/* The events that match every filter, sorted */
export function filterEvents(events, filters) {
  const { type, area, road, sort, search } = filters;

  return events.filter((event) => (
    (!type || event.type === type.value) &&
    (!area || event.service_area === area.value) &&
    (!road || matchRoad(event, road)) &&
    (!isSearching(filters) || matchEvent(event, search.trim()))
  )).sort(sortFunctions[sort.value]);
}

/* Sorting */

// short: for the button, which has room for "Priority"
export const sortOptions = [
  { value: 'delta', label: 'Priority' },
  { value: 'start', label: 'Start time', short: 'Start' },
  { value: 'author', label: 'Author' },
  { value: 'road', label: 'Road' },
  { value: 'id', label: 'Event ID', short: 'ID' },
];

const getStartTime = (event) => {
  if (event.type === 'Planned event') {
    return new Date(event.timing.startTime);
  }
  return new Date(event.created);
}

function getAuthorName(event) {
  return [event.user?.first_name, event.user?.last_name].filter(Boolean).join(' ');
}

const getSortableRoadName = (event) => {
  const name = (event.location?.start?.name || event.chainup?.name || '').toLowerCase();
  const number = getRoadNumber(name);
  if (!number) { return `1${name}`; }

  // By the number, then by its letter, then by the rest of the name
  const [, digits, letter] = /(\d+)(.?)/.exec(number);
  const rest = name.slice(name.indexOf(digits) + number.length);
  return `0${digits.padStart(3, '0')}${letter}${rest}`;
}

const sortBy = (getKey) => (a, b) => {
  const keyA = getKey(a);
  const keyB = getKey(b);
  if (keyA < keyB) { return -1; }
  return keyA > keyB ? 1 : 0;
};

const sortByDelta = sortBy((event) => event.delta);
const sortByStart = sortBy((event) => event.timing.startTime || '');

const sortFunctions = {
  // Events with nothing due come last, by when they start
  delta: (a, b) => sortByDelta(a, b) || sortByStart(a, b),
  start: sortBy(getStartTime),
  author: sortBy((event) => (getAuthorName(event) || event.user?.email || '').toLowerCase()),
  road: sortBy(getSortableRoadName),
  id: sortBy((event) => event.id),
}

/* Saved filters */

const NO_FILTERS = { type: null, area: null, road: null, sort: sortOptions[0], search: '' };

/* A list's filters, kept in this browser under the given key. Returns the filters
 * and a function that changes some of them.
 */
export function useSavedFilters(key) {
  const [ filters, setFilters ] = useState(
    () => ({ ...NO_FILTERS, ...JSON.parse(localStorage.getItem(key)) })
  );

  useEffect(() => {
    localStorage.setItem(key, JSON.stringify(filters));
  }, [key, filters]);

  return [ filters, (changes) => setFilters((prior) => ({ ...prior, ...changes })) ];
}
