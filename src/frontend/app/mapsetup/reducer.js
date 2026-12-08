import { isMidpoint, pointKey } from './helpers';

/* DBC22-7831: editor state for creating or editing an avalanche area.
 *
 * `mode` is null when closed, 'start' while waiting for the end pin, and
 * 'open' once the side panel shows.  Points are keyed 'start', 'midN' and
 * 'end', with `order` giving their order along the road.  A point's location
 * changes only once a new spot is accepted.
 *
 * `route` is the accepted line between start and end, lng/lat.  `lookups`
 * holds the lookups running: a pin's road by its key ('end' also while a new
 * end is checked) and 'route' for the line.  `midpointAdded` is set once a
 * midpoint's spot is first accepted, and stays set if it is removed;
 * `newMidpoint` is the last midpoint whose spot was first accepted.
 * `linked` is the point whose pin or side panel card has the pointer, so the
 * other one can show it too.  `errors` holds the missing names: `name` and
 * `points` by key.  Typing a name clears its error.
 *
 * Reference locations come from getNearby, so this reducer also handles the
 * actions it dispatches ('add to pending' and 'add candidates') the way the
 * event form reducer does for start and end.
 */

export function getInitialEditor() {
  return {
    mode: null,
    id: null,
    name: '',
    points: {},
    order: [],
    route: [],
    lookups: {},
    nextMid: 1,
    midpointAdded: false,
    newMidpoint: null,
    linked: null,
    has_active_events: false,
    errors: {},
  };
}

function newPoint(key, saved = {}) {
  return {
    key,
    id: saved.id || crypto.randomUUID(),
    name: saved.name || '',
    description: saved.description || '',
    location: saved.location ? structuredClone(saved.location) : { name: null, nearby: [], candidates: [] },
  };
}

function updatePoint(editor, key, changes) {
  const point = editor.points[key];
  if (!point) { return editor; }
  return { ...editor, points: { ...editor.points, [key]: { ...point, ...changes } } };
}

function withoutPointError(errors, key) {
  if (!errors.points?.[key]) { return errors; }

  const points = { ...errors.points };
  delete points[key];
  return { ...errors, points };
}

export default function editorReducer(editor, action) {
  switch (action.type) {
    case 'new': {
      return {
        ...getInitialEditor(),
        mode: 'start',
        points: { start: newPoint('start') },
        order: ['start'],
      };
    }

    case 'edit': {
      const area = action.value;
      const points = {};
      const order = area.points.map((saved, ii) => {
        const key = pointKey(ii, area.points.length);
        points[key] = newPoint(key, saved);
        return key;
      });

      return {
        ...getInitialEditor(),
        mode: 'open',
        id: area.id,
        name: area.name,
        points,
        order,
        route: area.geometry.coordinates,
        nextMid: area.points.length,
        has_active_events: area.has_active_events,
      };
    }

    case 'add point': {
      const { key } = action;
      const order = key === 'end'
        ? [...editor.order, 'end']
        : [...editor.order.slice(0, -1), key, ...editor.order.slice(-1)];

      const point = newPoint(key);
      if (action.location) { point.location = action.location; }

      return {
        ...editor,
        points: { ...editor.points, [key]: point },
        order,
        nextMid: isMidpoint(key) ? editor.nextMid + 1 : editor.nextMid,
      };
    }

    case 'remove point': {
      const points = { ...editor.points };
      delete points[action.key];
      return {
        ...editor,
        points,
        errors: withoutPointError(editor.errors, action.key),
        order: editor.order.filter((key) => key !== action.key),
        mode: action.key === 'end' ? 'start' : editor.mode,
        linked: editor.linked === action.key ? null : editor.linked,
      };
    }

    case 'update location': {
      const updated = updatePoint(editor, action.key, { location: action.value });
      if (updated === editor || !isMidpoint(action.key)) { return updated; }

      const placed = !!editor.points[action.key].location?.coords;
      return { ...updated, midpointAdded: true, newMidpoint: placed ? editor.newMidpoint : action.key };
    }

    case 'update point': {
      const updated = updatePoint(editor, action.key, { [action.field]: action.value });
      if (updated === editor || action.field !== 'name') { return updated; }
      return { ...updated, errors: withoutPointError(editor.errors, action.key) };
    }

    case 'update mode': {
      return { ...editor, mode: action.value };
    }

    case 'update name': {
      if (!editor.errors.name) { return { ...editor, name: action.value }; }

      const errors = { ...editor.errors };
      delete errors.name;
      return { ...editor, name: action.value, errors };
    }

    case 'update order': {
      return { ...editor, order: action.value };
    }

    case 'update route': {
      return { ...editor, route: action.value };
    }

    case 'update lookup': {
      return { ...editor, lookups: { ...editor.lookups, [action.key]: action.value } };
    }

    // value: whether the pointer is on the point's pin or card.  Leaving a
    // point unlinks only that point, not one linked since
    case 'update linked': {
      if (action.value) { return editor.linked === action.key ? editor : { ...editor, linked: action.key }; }
      return editor.linked === action.key ? { ...editor, linked: null } : editor;
    }

    case 'update errors': {
      return { ...editor, errors: action.value };
    }

    case 'close': {
      return getInitialEditor();
    }

    case 'add to pending': {
      const location = editor.points[action.subkey]?.location;
      if (!location) { return editor; }

      const pending = new Set(location.pending instanceof Set ? location.pending : []);
      pending.add(action.value);
      return updatePoint(editor, action.subkey, { location: { ...location, pending } });
    }

    case 'add candidates': {
      const location = editor.points[action.subkey]?.location;
      if (!location) { return editor; }

      const candidates = (location.candidates || []).filter((c) => c.source !== action.source);
      candidates.push(...action.value);
      candidates.sort((a, b) => a.distance - b.distance);

      const pending = new Set(location.pending instanceof Set ? location.pending : []);
      pending.delete(action.source);
      return updatePoint(editor, action.subkey, { location: { ...location, candidates, pending } });
    }

    default: {
      return editor;
    }
  }
}
