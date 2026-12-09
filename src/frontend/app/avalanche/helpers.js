import * as turf from '@turf/turf';

import { LOCATION_BLANK, getInitialEvent } from '../events/forms';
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

/* Table rows */

// Ad-hoc for events added on the map, then whether a change or a clear awaits approval
export function rowTags(event) {
  const tags = [];
  if (!event.avalanche) { tags.push({ label: 'Ad-hoc' }); }

  if (event.clearing_requested) {
    tags.push({ label: 'Clearing requested', pending: true });
  } else if (event.awaiting_approval) {
    tags.push({ label: 'Awaiting approval', pending: true });
  }
  return tags;
}

// Only incidents have a next update
export function nextUpdateOf(event) {
  return (event.type === 'Incident' && event.timing?.nextUpdate) || null;
}

export function isOverdue(event, now = new Date()) {
  const nextUpdate = nextUpdateOf(event);
  return !!nextUpdate && new Date(nextUpdate) < now;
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

// The row's route: its area's, or for an ad-hoc event the route named as its highway
export function rowRoute(event, routes) {
  if (event.avalanche) { return event.avalanche.area.route; }
  return routes.find((route) => route.name === event.highway)?.id ?? null;
}

export function rowServiceArea(event) {
  return event.avalanche ? event.avalanche.area.service_area : event.service_area;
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
        routeOrder.get(rowRoute(event, routes)) ?? Infinity,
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
