import { isMidpoint, pointKey } from './helpers';

/* DBC22-7831: editor state for creating or editing an avalanche area.
 *
 * `mode` is null when closed, 'start' while waiting for the end pin, and
 * 'open' once the side panel shows.  Points are keyed 'start', 'midN' and
 * 'end', with `order` giving their order along the road.
 *
 * Pins reuse applyPinLocationUpdate and getNearby, so this reducer also
 * handles the actions they dispatch ('set <key>', 'add to pending' and 'add
 * candidates') the way the event form reducer does for start and end.
 */

export function getInitialEditor() {
  return {
    mode: null,
    id: null,
    name: '',
    points: {},
    order: [],
    nextMid: 1,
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
        nextMid: area.points.length,
        has_active_events: area.has_active_events,
      };
    }

    case 'add point': {
      const { key } = action;
      const order = key === 'end'
        ? [...editor.order, 'end']
        : [...editor.order.slice(0, -1), key, ...editor.order.slice(-1)];

      return {
        ...editor,
        points: { ...editor.points, [key]: newPoint(key) },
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
        order: editor.order.filter((key) => key !== action.key),
        mode: action.key === 'end' ? 'start' : editor.mode,
      };
    }

    case 'restore point': {
      return updatePoint(editor, action.key, { location: action.value });
    }

    case 'update point': {
      return updatePoint(editor, action.key, { [action.field]: action.value });
    }

    case 'update mode': {
      return { ...editor, mode: action.value };
    }

    case 'update name': {
      return { ...editor, name: action.value };
    }

    case 'update order': {
      return { ...editor, order: action.value };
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
      // 'set <key>' from applyPinLocationUpdate, as 'set start' in the event form
      if (action.type.startsWith('set ')) {
        const key = action.type.slice(4);
        const location = editor.points[key]?.location;
        if (!location) { return editor; }

        // a pin was moved: drop the old point's reference locations
        const value = action.value.pending
          ? { ...action.value, nearby: [] }
          : { ...location, ...action.value };
        return updatePoint(editor, key, { location: value });
      }

      return editor;
    }
  }
}
