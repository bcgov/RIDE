// External imports
import { faArrowsRotate, faMinus, faPlus } from '@fortawesome/pro-regular-svg-icons';

// Internal imports
import { PHRASES_LOOKUP } from '../references';
import { getRestrictionText } from '../restrictions';
import { formatVersionDay, formatVersionTime } from './VersionStamp';

const ICONS = { Added: faPlus, Removed: faMinus, Updated: faArrowsRotate };

const asList = (value) => (Array.isArray(value) ? value : [value]).filter((item) => item || item === 0);

// One line of a card: what changed, and its values as [{ current: [], previous: [] }].
// Empty when there's nothing to show on either side
function change(noun, updates) {
  const values = updates
    .map(({ current, previous }) => ({ current: asList(current), previous: asList(previous) }))
    .filter(({ current, previous }) => current.length + previous.length > 0);
  if (!values.length) { return []; }

  let verb = 'Updated';
  if (values.every(({ previous }) => !previous.length)) { verb = 'Added'; }
  else if (values.every(({ current }) => !current.length)) { verb = 'Removed'; }

  return [{ label: `${verb} ${noun}`, icon: ICONS[verb], values }];
}

const plural = (noun, items) => items?.length > 1 ? `${noun}s` : noun;

// Things picked from a list: those added, then those removed
function listChanges(noun, diff, describe) {
  return [
    ...change(plural(noun, diff.add), [{ current: diff.add?.map(describe) }]),
    ...change(plural(noun, diff.remove), [{ previous: diff.remove?.map(describe) }]),
  ];
}

// The server gives the old and new names, but only the old coordinates
function pointValues(diff, current) {
  if (diff.change === undefined) { return { current: diff.add, previous: diff.remove }; }
  if (Array.isArray(diff.change)) { return { current: diff.change[1], previous: diff.change[0] }; }
  return { current, previous: diff.change };
}

// The server gives added and removed references in no fixed order, so the same version could
// list them differently each time. Added ones go in the order they're picked in the location,
// ending with the typed one, and removed ones by name
function sortReferences({ add = [], remove = [] }, location) {
  const picked = (location?.nearby || []).map((place) => place.phrase);
  const position = (phrase) => picked.includes(phrase) ? picked.indexOf(phrase) : picked.length;
  return {
    add: [...add].sort((a, b) => position(a) - position(b)),
    remove: [...remove].sort((a, b) => a.localeCompare(b, 'en', { numeric: true })),
  };
}

// point: 'start ' or 'end ' for an event with both, otherwise ''
function pointChanges(diff, location, point) {
  const changes = [];
  if (diff.location) {
    changes.push(...change(`${point}location`, [pointValues(diff.location)]));
  }
  if (diff.name) {
    changes.push(...change(`${point}road`, [pointValues(diff.name)]));
  }
  if (diff.alias) {
    changes.push(...change(`${point}road alias`, [pointValues(diff.alias)]));
  }
  if (diff.nearby) {
    const { add, remove } = sortReferences(diff.nearby, location);
    const noun = add.length > 1 || remove.length > 1 ? 'reference locations' : 'reference location';
    changes.push(...change(point + noun, [{ current: add, previous: remove }]));
  }
  if (diff.coords) {
    const coords = location?.coords;
    const current = coords && `[${coords[0].toFixed(6)}, ${coords[1].toFixed(6)}]`;
    changes.push(...change(`${point}coordinates`, [pointValues(diff.coords, current)]));
  }
  return changes;
}

function locationChanges({ diff, location }) {
  const isLinear = !!(location.end?.name || diff.end);
  const startPoint = isLinear ? 'start ' : '';
  return [
    ...(diff.start ? pointChanges(diff.start, location.start, startPoint) : []),
    ...(diff.end ? pointChanges(diff.end, location.end, 'end ') : []),
  ];
}

function detailChanges({ diff, details, additional, external }) {
  const changes = ['direction', 'severity', 'category', 'situation']
    .filter((key) => diff[key] !== undefined)
    .flatMap((key) => change(key, [{
      current: PHRASES_LOOKUP[details[key]] || details[key],
      previous: PHRASES_LOOKUP[diff[key]] || diff[key],
    }]));

  if (diff.additional !== undefined) {
    changes.push(...change('additional message', [{ current: additional, previous: diff.additional }]));
  }
  if (diff.link !== undefined) {
    changes.push(...change('external link', [{ current: external?.url, previous: diff.link }]));
  }
  return changes;
}

function delayChanges({ diff, delays }) {
  if (diff.delay_amount === undefined && diff.delay_unit === undefined) { return []; }

  const describe = (amount, unit) => {
    const unitText = Number(amount) === 1 ? unit?.replace(/s$/, '') : unit;
    return amount > 0 ? `${amount} ${unitText}` : null;
  };
  return change('estimated delay', [{
    current: describe(delays.amount, delays.unit),
    previous: describe(diff.delay_amount ?? delays.amount, diff.delay_unit ?? delays.unit),
  }]);
}

function impactChanges(event) {
  return [
    ...(event.diff.impacts ? listChanges('traffic impact', event.diff.impacts, (impact) => impact.label) : []),
    ...delayChanges(event),
  ];
}

// A restriction as it was, from the server's list of what changed in it:
// ['change', key, [old, new]] or ['add', '', [[key, new], ...]]
function restrictionBefore(restriction, entries) {
  const before = { ...restriction };
  entries.forEach(([kind, key, value]) => {
    if (kind === 'change') { before[key] = value[0]; }
    if (kind === 'add') { value.forEach(([added]) => { delete before[added]; }); }
    if (kind === 'remove') { value.forEach(([removed, old]) => { before[removed] = old; }); }
  });
  return before;
}

function restrictionChanges({ diff, restrictions }) {
  if (!diff.restrictions) { return []; }

  const updates = (diff.restrictions.change || []).flatMap(({ id, diff: entries }) => {
    const restriction = restrictions.find((item) => item.id === id);
    return restriction ? [{
      current: getRestrictionText(restriction),
      previous: getRestrictionText(restrictionBefore(restriction, entries)),
    }] : [];
  });

  return [
    ...listChanges('restriction', diff.restrictions, getRestrictionText),
    ...change(plural('restriction', updates), updates),
  ];
}

function conditionChanges({ diff }) {
  return diff.conditions ? listChanges('condition', diff.conditions, (condition) => condition.label) : [];
}

function timingChanges({ type, diff, timing, location }, before) {
  const timeZone = location.start?.timezone;

  // A planned event in an avalanche area is in effect for whole days, each version's in its own
  // time zone: moved to an area in another one its times change, but not its days
  const dateOnly = type === 'Planned event' && !!location.avalanche;
  const describe = dateOnly ? formatVersionDay : formatVersionTime;
  const previousZone = (dateOnly && before?.location.start?.timezone) || timeZone;

  const timeChange = (noun, current, previous) => {
    if (previous === undefined) { return []; }
    const values = { current: describe(current, timeZone), previous: describe(previous, previousZone) };
    return dateOnly && values.current === values.previous ? [] : change(noun, [values]);
  };
  const endTime = timeChange(dateOnly ? 'end date' : 'end time', timing.endTime, diff.end_time);

  if (type !== 'Planned event') {
    return [...timeChange('next update', timing.nextUpdate, diff.next_update), ...endTime];
  }

  const updates = (diff.schedules?.change || []).map(([previous, current]) => ({ current, previous }));
  return [
    ...timeChange(dateOnly ? 'start date' : 'start time', timing.startTime, diff.start_time),
    ...endTime,
    ...(diff.schedules ? listChanges('schedule', diff.schedules, (schedule) => schedule) : []),
    ...change(plural('schedule', updates), updates),
  ];
}

// What a version changed from the one before it, as titled groups of lines
export function getChanges(event, before) {
  return [
    { title: 'Location', changes: locationChanges(event) },
    { title: 'Details', changes: detailChanges(event) },
    { title: 'Traffic impact', changes: impactChanges(event) },
    { title: 'Restrictions', changes: restrictionChanges(event) },
    { title: 'Conditions', changes: conditionChanges(event) },
    { title: 'Timing', changes: timingChanges(event, before) },
  ].filter(({ changes }) => changes.length > 0);
}
