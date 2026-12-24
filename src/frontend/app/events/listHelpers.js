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

function matchRoad(event, road) {
  const start = event?.location?.start;
  const end = event?.location?.end;
  const roadLabel = road?.label || '';

  if (event.segment?.route) { return event.segment.route === road?.value; }

  if (roadLabel.startsWith('Highway ')) {
    const route = roadLabel.split(' ').pop();
    if (route) {
      if (start?.HIGHWAY_ROUTE_NUMBER === route) { return true; }
      if (end?.HIGHWAY_ROUTE_NUMBER === route) { return true; }
    }
  } else {
    const route = roadLabel.toLowerCase().replaceAll(/[^a-z ]*/g, '');
    if (route === start?.name?.toLowerCase() ||
        (start?.useAlias && route === start?.alias?.toLowerCase())) {
      return true;
    }
    if (route === end?.name?.toLowerCase() ||
        (end?.useAlias && route === end?.alias?.toLowerCase())) {
      return true;
    }
  }

  return false;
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
  const name = (event.location?.start?.name || '').toLowerCase();
  const matches = name.match(/^hwy (\d+)(\w*)$/);
  if (matches) {
    let hwyNum = `000${matches[1]}`;
    hwyNum = hwyNum.slice(hwyNum.length - 3);
    return `0hwy ${hwyNum}${matches[2] || ''}`;
  }
  return `1${name}`;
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
