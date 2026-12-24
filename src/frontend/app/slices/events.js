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
  // background: the map's poll, marked so the backend can tell it from a load
  async ({ background = false } = {}) => {
    const response = await client.get(`${API_HOST}/api/events/internal`, { background });
    return response.data.map(parseEventTimes);
  },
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
  refreshThunk as refreshEvents,
  selectStatus as selectEventsStatus,
  selectLoaded as selectEventsLoaded,
  selectPending,
};

export default slice.reducer;
