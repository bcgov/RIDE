import { createAsyncThunk, createEntityAdapter, createSelector, createSlice } from '@reduxjs/toolkit';
import { TZDate } from '@date-fns/tz';

import { API_HOST } from '../env.js';

import client from './client';

const eventsAdapter = createEntityAdapter({
  selectId: (event) => `${event.id}v${event.version}`,
  sortComparer: (a, b) => { return b.last_updated < a.last_updated ? 1 : -1; }
})

/* The API returns times as ISO strings; the event form expects Dates in the
 * start location's timezone.  Converts the event's times in place and returns
 * the event.
 */
export function parseEventTimes(event) {
  const timezone = event.location?.start?.timezone || 'America/Vancouver';
  ['nextUpdate', 'startTime', 'endTime'].forEach((key) => {
    if (event.timing?.[key]) {
      event.timing[key] = new TZDate(event.timing[key], timezone);
    }
  });
  return event;
}

// An event's notes, newest first, with a note just saved in its place
export function withNote(notes, note) {
  const isNew = !notes.some(({ id }) => id === note.id);
  return isNew ? [note, ...notes] : notes.map((other) => (other.id === note.id ? note : other));
}

// The events of a list, read again when something was saved here meanwhile, as that may be
// missing from the answer. getWrites: gives the number of saves so far
export async function readEvents(url, getWrites) {
  let response;
  for (let attempt = 0; attempt < 3; attempt++) {
    const before = getWrites();
    response = await client.get(url);
    if (getWrites() === before) { break; }
  }
  return response.data.map(parseEventTimes);
}

export const refreshThunk = createAsyncThunk(
  'events/refresh',
  (arg, thunkApi) => readEvents(`${API_HOST}/api/events/internal`, () => thunkApi.getState().events.writes),
  {
    condition(arg, thunkApi) {
      return selectStatus(thunkApi.getState()) === 'idle';
    }
  }
);

const selectStatus = (state) => state.events.status;
const selectLoaded = (state) => state.events.loaded;
const selectPending = (state) => {
  return Object.values(state.events.entities).filter(
    (e) => e.latest && !e.latest_approved
  );
}

const memoizedPending = createSelector(
  state => state.events.entities,
  (events) =>  Object.values(events).filter((event) => event.latest && !event.latest_approved),
);

export const slice = createSlice({
  name: 'events',

  initialState: eventsAdapter.getInitialState({
    byId: {},
    status: 'idle',
    loaded: false,  // DBC22-7322: set after the first refresh
    error: null,
    writes: 0,  // saves made here, for a refresh already under way
  }),

  reducers: {
    // An event just saved takes the place of its earlier versions, without
    // waiting for the next refresh
    eventSaved: {
      prepare: (event) => ({ payload: parseEventTimes(structuredClone(event)) }),
      reducer: (state, action) => {
        const saved = action.payload;
        Object.entries(state.entities).forEach(([key, event]) => {
          if (event.id !== saved.id) { return; }
          if (event.latest_approved && !saved.approved) {
            event.latest = false;  // still published while the new one awaits approval
          } else {
            eventsAdapter.removeOne(state, key);
          }
        });
        eventsAdapter.setOne(state, saved);
        state.byId[saved.id.split('-')[1]] = eventsAdapter.selectId(saved);
        state.writes += 1;
      },
    },

    // An internal note just added or changed, which makes no new version of its event
    noteSaved: (state, action) => {
      const { eventId, note } = action.payload;
      Object.values(state.entities).forEach((event) => {
        if (event.id === eventId) { event.notes = withNote(event.notes, note); }
      });
      state.writes += 1;
    },
  },

  extraReducers: (builder) => {
    builder
      .addCase(refreshThunk.pending, (state) => {
        state.status = 'pending';
      })
      .addCase(refreshThunk.fulfilled, (state, action) => {
        state.status = 'idle';
        state.loaded = true;
        state.byId = action.payload.reduce((acc, curr) => {
          acc[curr.id.split('-')[1]] = curr.id + 'v' + curr.version;
          return acc;
        }, {})
        eventsAdapter.setAll(state, action.payload);
      })
      .addCase(refreshThunk.rejected, (state, action) => {
        state.status = 'idle';  // keep polling, so a failed refresh doesn't stop updates
        state.error = action.error.message ?? 'Unknown Error';
      });
  }
});

export const { eventSaved, noteSaved } = slice.actions;

export const {
  selectAll: selectAllEvents,
  selectById: selectEventById,
  selectIds: selectEventIds,
} = eventsAdapter.getSelectors((state) => state.events)
export {
  memoizedPending,
  refreshThunk as refreshEvents,
  selectStatus as selectEventsStatus,
  selectLoaded as selectEventsLoaded,
  selectPending,
};

export default slice.reducer;
