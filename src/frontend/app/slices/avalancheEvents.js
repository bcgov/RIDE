import { createAsyncThunk, createEntityAdapter, createSlice } from '@reduxjs/toolkit';

import { API_HOST } from '../env.js';

import client from './client.js';
import { withTzDates } from './events.js';

/* DBC22-7472: active avalanche events on the Avalanche page */

const adapter = createEntityAdapter();

const refreshThunk = createAsyncThunk(
  'avalancheEvents/refresh',
  async (arg, thunkApi) => {
    // a save, reconfirm or clear that lands meanwhile may be missing: read the list again
    const writes = () => thunkApi.getState().avalancheEvents.writes;
    let response;
    for (let attempt = 0; attempt < 3; attempt++) {
      const before = writes();
      response = await client.get(`${API_HOST}/api/avalanche-events`);
      if (writes() === before) { break; }
    }
    return response.data.map(withTzDates);
  },
  {
    condition(arg, thunkApi) { return selectStatus(thunkApi.getState()) === 'idle'; }
  }
);

const selectStatus = (state) => state.avalancheEvents.status;
const selectLoaded = (state) => state.avalancheEvents.loaded;
const selectError = (state) => state.avalancheEvents.error;

export const slice = createSlice({
  name: 'avalancheEvents',
  initialState: adapter.getInitialState({
    status: 'idle',
    loaded: false,
    writes: 0,
    error: null,
  }),

  reducers: {
    // a row saved, reconfirmed or approved here; counted as a write so an
    // earlier read can't undo it
    upsertAvalancheEvent: {
      reducer(state, action) {
        state.writes += 1;
        adapter.upsertOne(state, action.payload);
      },
      // a copy, so the caller's event keeps its own timing
      prepare(event) {
        return { payload: withTzDates({ ...event, timing: { ...event.timing } }) };
      },
    },

    // a row cleared here
    removeAvalancheEvent(state, action) {
      state.writes += 1;
      adapter.removeOne(state, action.payload);
    },
  },

  extraReducers: (builder) => {
    builder
      .addCase(refreshThunk.pending, (state) => { state.status = 'pending'; })
      .addCase(refreshThunk.fulfilled, (state, action) => {
        state.status = 'idle';
        state.loaded = true;
        state.error = null;
        adapter.setAll(state, action.payload);
      })
      .addCase(refreshThunk.rejected, (state, action) => {
        state.status = 'idle';
        state.error = action.error.message ?? 'Unknown Error';
      });
  }
});

export const { upsertAvalancheEvent, removeAvalancheEvent } = slice.actions;

export const {
  selectAll: selectAllAvalancheEvents,
  selectById: selectAvalancheEventById,
  selectIds: selectAvalancheEventIds,
} = adapter.getSelectors((state) => state.avalancheEvents);
export {
  selectStatus as selectAvalancheEventsStatus,
  selectLoaded as selectAvalancheEventsLoaded,
  selectError as selectAvalancheEventsError,
  refreshThunk as refreshAvalancheEvents,
};

export default slice.reducer;
