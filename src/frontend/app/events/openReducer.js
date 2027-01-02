import { getInitialEvent } from './forms';
import eventReducer from './forms/reducer';

/* What is open on the Events page. Two things can be, each closing on its own:
 *   event: beside the lists, in the preview or the form; blank when there is none
 *   picked or sign: at the right edge, an event or a message sign picked on the map
 *   last: the place opened last, 'left' or 'right'
 */
export const getNothingOpen = () => ({ event: getInitialEvent(), picked: null, sign: null, last: 'left' });

const isFormOpen = (event) => event.showForm || event.showHistory;

// The place opened last, of those still open; null when there is none
export function getLastOpen({ event, picked, sign, last }) {
  const left = isFormOpen(event) || !!event.id;
  const right = !!(picked || sign);
  if (left && right) { return last; }
  return (left && 'left') || (right && 'right') || null;
}

// Opens an event, or with none closes the one beside the lists
function resetForm(state, action) {
  const { event, picked } = state;
  if (isFormOpen(event) && !action.cancel) { return state; } // it may have unsaved edits

  if (action.fromMap) {
    const opened = eventReducer(getInitialEvent(), action);
    return {
      event: event.id === opened.id ? getInitialEvent() : event,
      picked: opened,
      sign: null,
      last: 'right',
    };
  }

  const opened = eventReducer(event, action);
  if (isFormOpen(opened)) { return { ...getNothingOpen(), event: opened }; }
  return { ...state, event: opened, picked: picked?.id === opened.id ? null : picked, last: 'left' };
}

// New data for an event, wherever it is open
function updateEvent(state, action) {
  const { event, picked } = state;
  const updated = eventReducer(event, action);
  const updatedPicked = picked && eventReducer(picked, action);
  if (updated === event && updatedPicked === picked) { return state; }
  return { ...state, event: updated, picked: updatedPicked };
}

// Actions with another type are for the event beside the lists
export default function openReducer(state, action) {
  const { event } = state;

  switch (action.type) {
    case 'reset form':
      return resetForm(state, action);

    // Saved from the map's menu: stays where it is open, otherwise opens at the right edge
    case 'show saved': {
      const { value } = action;
      return openReducer(state, { type: 'reset form', value, showPreview: true, fromMap: value.id !== event.id });
    }

    case 'pick sign':
      return isFormOpen(event) ? state : { ...state, picked: null, sign: action.value, last: 'right' };

    case 'close picked':
      return { ...state, picked: null, sign: null };

    case 'close last':
      return openReducer(state, { type: getLastOpen(state) === 'right' ? 'close picked' : 'reset form' });

    // For windows with room for one
    case 'keep last':
      return openReducer(state, { type: getLastOpen(state) === 'right' ? 'reset form' : 'close picked' });

    case 'update event':
      return updateEvent(state, action);

    case 'update sign':
      return state.sign?.id === action.value.id ? { ...state, sign: action.value } : state;

    default:
      return { ...state, event: eventReducer(event, action) };
  }
}
