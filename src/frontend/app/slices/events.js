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

export const refreshThunk = createAsyncThunk(
  'events/refresh',
  async () => {
    const response = await client.get(`${API_HOST}/api/events/internal`);
    return response.data.map(parseEventTimes);
  },
  {
    condition(arg, thunkApi) {
      return selectStatus(thunkApi.getState()) === 'idle';
    }
  }
);

// DBC22-8102: the versions of one event, asked for on its own so a linked
// event can open before the whole list arrives
const fetchLinkedThunk = createAsyncThunk(
  'events/fetchLinked',
  async (id) => {
    const response = await client.get(`${API_HOST}/api/events/internal?id=${encodeURIComponent(id)}`);
    return response.data.map(parseEventTimes);
  },
  {
    // asked once; the whole list will do if it's already in
    condition(arg, thunkApi) {
      const state = thunkApi.getState().events;
      return !state.loaded && state.linkedStatus === 'idle';
    }
  }
);

const selectStatus = (state) => state.events.status;
const selectLoaded = (state) => state.events.loaded;
// DBC22-8102: an events request has answered: the first refresh, whether or
// not it worked, or a linked event's own request, whose form reads boundaries
const selectSettled = (state) => (
  state.events.loaded || state.events.error !== null || state.events.linkedStatus === 'fetched'
);
// DBC22-8102: the linked event's versions are in, from its own request or the first refresh
const selectLinkedReady = (state) => state.events.loaded || state.events.linkedStatus === 'fetched';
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
    linkedStatus: 'idle',  // DBC22-8102: 'fetched' once a linked event's own request answers
    error: null
  }),

  reducers: {},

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
      })
      .addCase(fetchLinkedThunk.pending, (state) => {
        state.linkedStatus = 'pending';
      })
      .addCase(fetchLinkedThunk.rejected, (state) => {
        state.linkedStatus = 'failed';  // the first refresh opens it instead
      })
      .addCase(fetchLinkedThunk.fulfilled, (state, action) => {
        state.linkedStatus = 'fetched';
        if (state.loaded) { return; }  // the whole list is in, and newer

        action.payload.forEach((event) => {
          state.byId[event.id.split('-')[1]] = event.id + 'v' + event.version;
        });
        eventsAdapter.upsertMany(state, action.payload);
      });
  }
});

export const {
  selectAll: selectAllEvents,
  selectById: selectEventById,
  selectIds: selectEventIds,
} = eventsAdapter.getSelectors((state) => state.events)
export {
  memoizedPending,
  fetchLinkedThunk as fetchLinkedEvent,
  refreshThunk as refreshEvents,
  selectStatus as selectEventsStatus,
  selectLoaded as selectEventsLoaded,
  selectSettled as selectEventsSettled,
  selectLinkedReady as selectLinkedEventReady,
  selectPending,
};

export default slice.reducer;
