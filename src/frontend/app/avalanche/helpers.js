import * as turf from '@turf/turf';

import { LOCATION_BLANK, getInitialEvent } from '../events/forms';
import { matchRoad } from '../events/listHelpers';
import { FORM_CATEGORY_PHRASE } from '../events/references';

/* DBC22-7472: avalanche areas and events on the Avalanche page */

// Highway names in number order, so "Highway 37A" comes after "Highway 5"
const compareNames = (a, b) => a.localeCompare(b, 'en', { numeric: true });

const compare = (a, b) => {
  if (a === b) { return 0; }
  return a < b ? -1 : 1;
};

// Limited to the service area ids given, when there are any
const inServiceAreas = (area, serviceAreaIds) => !serviceAreaIds || serviceAreaIds.includes(area.area);

/* Location card options */

// The highways that have avalanche areas
export function highwayOptions(areas, serviceAreaIds) {
  const names = new Set(
    areas.filter((area) => inServiceAreas(area, serviceAreaIds)).map((area) => area.road_name).filter(Boolean)
  );
  return [...names].sort(compareNames);
}

// The aliases of an avalanche area's roads, as the server's area_aliases
export function areaAliases(area) {
  const aliases = new Set();
  (area?.points || []).forEach(({ location }) => {
    (location?.aliases || []).forEach((alias) => { if (alias) { aliases.add(alias); } });
    if (location?.alias) { aliases.add(location.alias); }
  });
  return [...aliases].sort(compareNames);
}

// The aliases of a highway's avalanche areas
export function aliasOptions(areas, highway, serviceAreaIds) {
  const aliases = new Set(areasFor(areas, highway, serviceAreaIds).flatMap(areaAliases));
  return [...aliases].sort(compareNames);
}

// A highway's avalanche areas, by name
export function areasFor(areas, highway, serviceAreaIds) {
  return areas
    .filter((area) => area.road_name === highway && inServiceAreas(area, serviceAreaIds))
    .sort((a, b) => compareNames(a.name, b.name));
}

// The reference location for a point: "{name} ({description})", as the server builds it
function pointPhrase(point) {
  const name = (point.name || '').trim();
  const description = (point.description || '').trim();
  return description ? `${name} (${description})` : name;
}

// An event's start or end at an area point
export function toLocation(point, alias = null) {
  const location = structuredClone(point.location || {});
  delete location.candidates;
  delete location.pending;

  return {
    ...structuredClone(LOCATION_BLANK),
    ...location,
    alias,
    useAlias: true,
    nearby: [{ id: `avalanche-${point.id}`, source: 'avalanche', phrase: pointPhrase(point) }],
    point: { id: point.id, name: point.name, description: point.description || '' },
  };
}

// Length in km along the area between two of its points, in either order
export function lengthKm(area, startId, endId) {
  const points = area?.points || [];
  const start = points.find((point) => point.id === startId)?.location?.coords;
  const end = points.find((point) => point.id === endId)?.location?.coords;
  if (!start || !end || !area.geometry?.coordinates?.length) { return null; }

  const line = turf.lineSlice(turf.point(start), turf.point(end), turf.lineString(area.geometry.coordinates));
  return turf.length(line, { units: 'kilometers' });
}

// A new incident or planned event in an avalanche area, with the form open
export function getInitialAvalancheEvent(type = 'Incident') {
  const event = getInitialEvent(type);
  event.details.category = 'Avalanche';
  event.details.situation = FORM_CATEGORY_PHRASE[type].Avalanche[0].id;
  event.showForm = true;
  // nothing to preview until a start point is chosen
  event.showPreview = false;
  event.location.avalanche = { area: null, start: null, end: null };
  return event;
}

// The fields /api/avalanche-events adds to an event
const ROW_FIELDS = [
  'avalanche', 'highway', 'first_reported', 'last_updated_by', 'awaiting_approval', 'clearing_requested',
];

// A row as the event form edits it, without the page's own fields
export function toFormEvent(row) {
  const event = { ...row };
  ROW_FIELDS.forEach((field) => { delete event[field]; });
  return event;
}

// What someone can change in the form, in a form that can be compared. Without what changes by
// itself, such as the time zone of the start, and notes that are already saved
function getEdits({ location, details, impacts, delays, restrictions, timing, additional, external, notes }) {
  const { highway, alias, area, start, end } = location.avalanche || {};
  const toTime = (date) => date ? new Date(date).getTime() : null;

  return JSON.stringify([
    area || highway || null, start || null, end || null, alias || location.start?.alias || null,
    details, impacts, restrictions,
    // leaving these fields writes them back as text
    String(delays?.amount ?? ''), delays?.unit, additional || '', external?.url || '',
    toTime(timing.nextUpdate), toTime(timing.startTime), toTime(timing.endTime), timing.schedules || [],
    (notes || []).filter((note) => !note.id && note.text?.trim()).map((note) => note.text),
  ]);
}

// Whether the event in the form differs from the one that was opened in it
export function hasEdits(event, opened) {
  return getEdits(event) !== getEdits(opened);
}

/* Table rows */

// Statuses and texts for StatusPill: Ad-hoc for events added on the map, then whether a
// clear or a change awaits approval, which look alike
export function rowTags(event) {
  const tags = [];
  if (!event.avalanche) { tags.push({ status: 'adhoc' }); }

  if (event.clearing_requested) {
    tags.push({ status: 'clearing' });
  } else if (event.awaiting_approval) {
    tags.push({ status: 'clearing', text: 'Awaiting approval' });
  }
  return tags;
}

// Why Reconfirm is off: the server refuses events with a change or a clear awaiting approval
export function reconfirmBlocked(event) {
  if (event.clearing_requested) { return 'Clear or reject the clear request first'; }
  if (event.awaiting_approval) { return 'Approve or reject the change awaiting approval first'; }
  return null;
}

// Only incidents have a next update
export function nextUpdateOf(event) {
  return (event.type === 'Incident' && event.timing?.nextUpdate) || null;
}

// A start or end added on the map: its first reference location
function placeName(location) {
  return location?.nearby?.[0]?.phrase || (location?.useOther && location.other) || '';
}

// "Area - Start to End"; ad-hoc rows "Start to End"
export function rowPlace(event) {
  if (event.avalanche) {
    const { area, start, end } = event.avalanche;
    return `${area.name} - ${start.name} to ${end.name}`;
  }

  return [placeName(event.location?.start), placeName(event.location?.end)].filter(Boolean).join(' to ');
}

// The row's routes: its area's, or for an ad-hoc event those the Events page finds it by. A pin on
// Highway 37 doesn't say which part it is on, so it is on both Highway 37N and Highway 37S
export function rowRoutes(event, routes) {
  if (event.avalanche) { return [event.avalanche.area.route]; }
  return routes
    .filter(({ id, name }) => name === event.highway || matchRoad(event, { value: id, label: name }))
    .map(({ id }) => id);
}

// Road order, then area, then start point; ad-hoc rows after a road's areas
export function sortRows(rows, routes, areas) {
  const routeOrder = new Map(routes.map((route, ii) => [route.id, ii]));
  const areaPoints = new Map(areas.map((area) => [area.id, area.points || []]));

  const keyed = rows.map((event) => {
    const start = event.avalanche
      ? (areaPoints.get(event.avalanche.area.id) || []).findIndex((point) => point.id === event.avalanche.start.id)
      : -1;

    return {
      event,
      key: [
        Math.min(...rowRoutes(event, routes).map((id) => routeOrder.get(id) ?? Infinity)),
        event.avalanche ? 0 : 1,
        event.avalanche?.area.name || '',
        start < 0 ? Infinity : start,
        event.id,
      ],
    };
  });

  keyed.sort((a, b) => {
    const [routeA, adHocA, nameA, startA, idA] = a.key;
    const [routeB, adHocB, nameB, startB, idB] = b.key;
    return compare(routeA, routeB) || compare(adHocA, adHocB) || compareNames(nameA, nameB)
      || compare(startA, startB) || compare(idA, idB);
  });
  return keyed.map(({ event }) => event);
}
