import { TZDate } from '@date-fns/tz';

import { LOCATION_BLANK, SCHEDULE_BLANK, getInitialEvent, getLater, days_of_the_week } from './index';
import {
  CONDITIONS_FORMS, DELAYS_FORMS, DETAILS_FORMS, EXTERNAL_FORMS, FORM_CATEGORIES,
  FORM_PHRASE_CATEGORY, IMPACTS_FORMS, INTERNAL_FORMS, RESTRICTIONS_FORMS,
} from '../references';

function ensurePendingSet(point) {
  if (!(point.pending instanceof Set)) {
    point.pending = new Set();
  }
}

// Keeps the wall-clock time: 10:00 in `from` becomes 10:00 in `to`
function convertToTimezone(time, from, to) {
  // times may be ISO strings or plain Dates, so read them in the timezone the
  // form shows them in: the old location's, or the browser's if none is saved
  time = from ? new TZDate(time, from) : new Date(time);
  return new TZDate(
    time.getFullYear(), time.getMonth(), time.getDate(), time.getHours(), time.getMinutes(),
    to
  );
}

// The times as entered, moved to the time zone of a new start
function moveTimes(timing, from, to) {
  // Updates that don't carry a timezone (e.g., refreshing nearby suggestions)
  // would otherwise produce invalid dates.
  if (!to || to === from) { return timing; }

  const moved = { ...timing };
  if (moved.nextUpdate && !moved.nextUpdateIsDefault) {
    // only shift times when the user has entered a time explicitly
    moved.nextUpdate = convertToTimezone(moved.nextUpdate, from, to);
  }
  if (moved.startTime) { moved.startTime = convertToTimezone(moved.startTime, from, to); }
  if (moved.endTime) { moved.endTime = convertToTimezone(moved.endTime, from, to); }
  return moved;
}

export default function eventReducer(event, action) {
  switch (action.type) {
    case 'update event': {
      // An open form, on either of its tabs, keeps its unsaved edits
      if (event.id !== action.value.id || event.showForm || event.showHistory) { return event; }
      return {...event, ...action.value};
    }

    case 'set': {
      if (!Array.isArray(action.value)) { action.value = [action.value]; }
      action.value.forEach((value) => {
        if (value.section) {
          event[value.section] = { ...event[value.section], ...value,}
          delete event[value.section].section;
        } else {
          event = { ...event, ...value, }
        }
      });
      return {...event};
    }

    case 'set type': {
      const type = action.value.type === 'Road condition' ? 'ROAD_CONDITION' : action.value.type;
      if (type === event.type) { return event; }

      // Whatever the new type has no card for goes back to blank, so nothing
      // hidden is saved
      const blank = getInitialEvent(type);
      const changed = { ...event, type };
      if (!DETAILS_FORMS.includes(type)) { changed.details = blank.details; }
      if (!IMPACTS_FORMS.includes(type)) { Object.assign(changed, { impacts: [], is_closure: false }); }
      if (!DELAYS_FORMS.includes(type)) { changed.delays = blank.delays; }
      if (!RESTRICTIONS_FORMS.includes(type)) { changed.restrictions = []; }
      if (!CONDITIONS_FORMS.includes(type)) { changed.conditions = []; }
      if (!EXTERNAL_FORMS.includes(type)) { changed.external = blank.external; }
      if (!INTERNAL_FORMS.includes(type)) { changed.notes = []; }

      // Each type with details has its own situations, and not all have the same categories
      if (DETAILS_FORMS.includes(type)) {
        const { category, situation } = changed.details;
        changed.details = {
          ...changed.details,
          category: FORM_CATEGORIES[type]?.includes(category) ? category : null,
          situation: FORM_PHRASE_CATEGORY[type]?.[situation] ? situation : null,
        };
      }

      if (type === 'ROAD_CONDITION') {
        changed.timing = blank.timing;
      } else if (type === 'Incident') {
        changed.timing = {
          ...event.timing,
          nextUpdate: getLater(changed.details.severity),
          nextUpdateIsDefault: true,
          startTime: null,
          schedules: [],
        };
      } else { // Planned event
        changed.timing = { ...event.timing, nextUpdate: null };
      }
      return changed;
    }

    case 'set start': {
      const timing = moveTimes(event.timing, event.location.start.timezone, action.value.timezone);
      // don't mutate the old state: StrictMode runs reducers twice, and the
      // second run would see the new timezone and skip the conversion
      const start = { ...event.location.start, ...action.value };
      return {...event, timing, location: { ...event.location, start } };
    }

    // An event in an avalanche area. action.value holds the selects (highway, alias, and the
    // ids of the area, start and end), action.start and action.end the locations of the
    // points, or null while a point isn't chosen
    case 'set avalanche': {
      const { avalanche, start: oldStart } = event.location;
      const moved = action.value.start !== avalanche.start || action.value.end !== avalanche.end;

      // Without a new time zone the old one stays, so the times entered in it still read the same
      const start = { ...(action.start || structuredClone(LOCATION_BLANK)) };
      start.timezone ||= oldStart.timezone;

      return {
        ...event,
        timing: moveTimes(event.timing, oldStart.timezone, start.timezone),
        location: {
          ...event.location,
          avalanche: { ...avalanche, ...action.value },
          start,
          end: action.end || structuredClone(LOCATION_BLANK),
        },
        // the saved line is between the old points; the server draws the new one
        geometry: moved ? undefined : event.geometry,
        // nothing to preview without a start
        showPreview: !!start.name && event.showPreview,
      };
    }

    case 'set end': {
      event.location.end = { ...LOCATION_BLANK, ...event.location.end, ...action.value };
      return {...event};
    }
    case 'set alias': {
      event.location[action.key].alias = action.value;
      return {...event};
    }
    case 'toggle alias': {
      event.location[action.key].useAlias = action.value;
      return {...event};
    }
    case 'set other': {
      event.location[action.key].other = action.value;
      return {...event};
    }

    case 'toggle checked': {
      const nearby = event.location[action.key].nearby[action.value];
      nearby.include = !action.checked;
      return {...event};
    }
    case 'toggle other': {
      event.location[action.key].useOther = !action.checked;
      return {...event};
    }

    case 'add nearby': {
      if (event.location[action.key].nearby.filter((nearby) => nearby.id === action.candidate.id).length === 0) {
        event.location[action.key].nearby.push(structuredClone(action.candidate));
      }
      return {...event};
    }

    case 'remove nearby': {
      event.location[action.key].nearby = event.location[action.key].nearby.filter((nearby) => nearby.id !== action.id);
      return {...event};
    }

    case 'add to pending': {
      const point = event.location[action.subkey];
      ensurePendingSet(point);
      point.pending.add(action.value);
      return {...event}
    }

    case 'add candidates': {
      const point = event.location[action.subkey];

      let candidates = (point.candidates || []).filter((c) => c.source !== action.source);
      candidates.push(...action.value)
      candidates.sort((a, b) => a.distance - b.distance);
      point.candidates = candidates;

      if (action.value.length === 0) {
        point.nearby = point.nearby.filter((nearby) => nearby.source !== action.source);
      } else {
        // update existing nearbies
        if (action.source === 'municipalities') {
          if (action.value[0].id === 'municipality-error') {
            if (point.nearby[0]?.source === 'municipalities') {
              point.nearby.shift(); // municipality wasn't returned, so remove it.
            }
          } else if (point.nearby[0]?.id !== action.value[0]?.id) {
            if (point.nearby[0]?.source === 'municipalities') {
              // municipality in nearby is outdated, so update it.
              Object.assign(point.nearby[0], action.value[0]);
            } else if (action.value[0].id !== 'municipality-error') {
              point.nearby.unshift(action.value[0]);
            }
          }
        } else {
          for (const candidate of action.value) {
            point.nearby.forEach((nearby) => {
              if (nearby.id === candidate.id) {
                Object.assign(nearby, candidate);
              }
            })
          }
        }
      }

      // remove pending flag
      ensurePendingSet(point);
      point.pending.delete(action.source);

      return {...event};
    }

    case 'add searched': {
      const point = event.location[action.subkey];

      let searched = (point.searched || []).filter((c) => c.source !== action.source);
      searched.push(...action.value)
      searched.sort((a, b) => a.distance - b.distance);
      point.searched = searched;

      // update existing nearbies
      for (const candidate of action.value) {
        point.nearby.forEach((nearby) => {
          if (nearby.id === candidate.id) {
            Object.assign(nearby, candidate);
          }
        })
      }

      // remove pending flag
      ensurePendingSet(point);
      point.pending.delete(action.source);

      return {...event};
    }

    case 'reset searched': {
      const point = event.location[action.subkey];
      point.search = '';
      point.searched = [];
      return {...event};
    }

    case 'set search': {
      const point = event.location[action.subkey];
      point.search = action.search;
      point.searched = [];
      return {...event};
    }

    case 'toggle days': {
      const schedule = structuredClone(event.timing.schedules[action.index]);
      const days = Array.isArray(action.days) ? action.days : [action.days];
      for (const day of days) {
        schedule[day] = action.value;
      }
      event.timing.schedules[action.index] = schedule;
      return {...event};
    }

    case 'set days': {
      const schedule = event.timing.schedules[action.index];
      for (const day of days_of_the_week) { schedule[day] = false; }
      const days = Array.isArray(action.days) ? action.days : [action.days];
      for (const day of days) { schedule[day] = true; }
      return {...event};
    }

    case 'set schedule': {
      const schedule = event.timing.schedules[action.index];
      event.timing.schedules[action.index] = { ...schedule, ...action.value };
      return {...event};
    }

    case 'remove schedule': {
      event.timing.schedules = event.timing.schedules.filter((s) => s.id !== action.id);
      return {...event};
    }

    // action.id is the new schedule's id; action.days are the days it starts with
    case 'add schedule': {
      if (event.timing.schedules.some((schedule) => schedule.id === action.id)) { return event; }
      const schedule = { ...structuredClone(SCHEDULE_BLANK), id: action.id };
      for (const day of action.days || []) { schedule[day] = true; }
      return {
        ...event,
        timing: { ...event.timing, schedules: [...event.timing.schedules, schedule] },
      };
    }

    case 'set severity': {
      event.details.severity = action.value;
      if (event.type === 'Incident' && event.timing.nextUpdateIsDefault) {
        event.timing.nextUpdate = getLater(action.value);
      }
      return {...event};
    }

    case 'set category': {
      if (action.value === action.previous) { return event; }
      event.details.category = action.value;
      event.details.situation = null;
      return {...event};
    }

    case 'set situation': {
      event.details.situation = action.value;
      if (!event.details.category) {
        event.details.category = FORM_PHRASE_CATEGORY[event.type][action.value];
      }
      return {...event};
    }

    case 'update list': {
      let found = false;
      const items = event[action.section].map((item) => {
        if (item.id === action.id) {
          found = true;
          return action.value;
        }
        return item;
      })
      if (!found) {
        items.push(action.value);
      }
      if (action.section === 'impacts') {
        event.is_closure = items.filter((item) => item.closed).length > 0;
      }
      return {...event, [action.section]: items};
    }

    case 'remove from list': {
      const items = event[action.section].filter((item) => item.id !== action.id);
      if (action.section === 'impacts') {
        event.is_closure = items.filter((item) => item.closed).length > 0;
      }
      return {
        ...event,
        [action.section]: items,
      };
    }
    case 'update item': {
      // event[action.section] = event[action.section].filter((item) => item.id !== action.id)
      const items = event[action.section].map((item) => {
        if (item.id === action.id) {
          return { ...item, ...action.value };
        }
        return item;
      })
      return {...event, [action.section]: items};
    }

    case 'change order': {
      let obj = event;
      let segments = action.section.split('.');
      const final = segments.pop();
      for (const segment of segments) { obj = obj[segment]; }
      obj[final] = action.value;
      return {...event};
    }

    case 'change nearby order': {
      event.location[action.subkey].nearby = action.value;
      return {...event};
    }

    case 'set additional': {
      return { ...event, additional: action.value };
    }

    case 'set preview': {
      // Picking a past version opens the preview, which is what shows it
      return { ...event, preview: action.value, showPreview: event.showPreview || !!action.value };
    }

    case 'set note': {
      return { ...event, notes: [{ text: action.value }] };
    }

    case 'remove location': {
      event.location[action.key] = structuredClone(LOCATION_BLANK);
      return { ...event };
    }

    case 'swap location': {
      event.location[action.target] = action.value;
      event.location[action.source] = structuredClone(LOCATION_BLANK);
      return { ...event };
    }

    case 'swap locations': {
      event.location.start = action.start;
      event.location.end = action.end;
      return { ...event };
    }

    case 'reset form': {
      if ((event.showForm || event.showHistory) && !action.cancel) {
        return event; // disallow resetting if form is open, on either of its tabs
      }
      if (action.value) {
        const event = structuredClone(typeof(action.value) === 'function' ? action.value() : action.value);
        event.showPreview = !!action.showPreview;
        event.showForm = !!action.showForm;
        event.showHistory = !!action.showHistory;

        // Saved while its road was still being looked up: offer to look it up again
        if (event.showForm || event.showHistory) {
          [event.location.start, event.location.end].forEach((point) => {
            if (point?.name === 'pending') {
              Object.assign(point, { name: 'error', pending: false, lookupFailed: true });
            }
          });
        }
        return event;
      } else if (action.showForm) {
        return { ...event, showPreview: false };
      } else {
        return getInitialEvent();
      }
    }

    case 'show history': {
      if (action.show) {
        return { ...event, showForm: false, showHistory: true };
      } else {
        return { ...event, showForm: true, showHistory: false, preview: null };
      }
    }

    // A note can be saved after its form has closed and another event has opened
    case 'add note': {
      if (action.eventId !== event.id) { return event; }
      const notes = [action.value, ... event.notes];
      return { ...event, notes }
    }

    case 'update note': {
      if (action.eventId !== event.id) { return event; }
      const notes = event.notes.map((note) => (
        note.id === action.value.id ? action.value : note
      ));
      return { ...event, notes }
    }

    case 'remove note': {
      const notes = event.notes.filter((note) => note.id !== action.value.id );
      return { ...event, notes }
    }

    default: {
      throw new Error('Unrecognized action: ' + action?.type);
    }
  }
}
