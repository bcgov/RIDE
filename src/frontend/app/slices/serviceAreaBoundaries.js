import { createAsyncThunk, createEntityAdapter, createSlice } from '@reduxjs/toolkit';

import { API_HOST } from '../env.js';

const adapter = createEntityAdapter({
  sortComparer: (a, b) => { return b.sortingOrder < a.sortingOrder ? 1 : -1; }
})

const url = `${API_HOST}/api/service_areas/boundaries`;

// data must be an array of non-zero length, and the geometry coordinates must not be empty
const validList = (data) => Array.isArray(data) && data.length > 1 && data[0].geometry?.coordinates[0];

// DBC22-8102: whether the browser kept a copy, which refreshing reads without
// a request
const isKept = async () => !!(await (await caches.open('boundaries')).match(url));

const refreshThunk = createAsyncThunk(
  'serviceAreaBoundaries/refresh',
  async () => {
    const cache = await caches.open('boundaries');
    let cached = await cache.match(url);
    if (cached) {
      const data = await cached.json();
      if (validList(data)) {
        return data;
      }
      await cache.delete(url);
    }

    const response = await fetch(url, {
      method: 'GET',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
    });

    const data = await response.json();
    if (!response.ok) {
      throw new Error(typeof data?.detail === 'string' ? data.detail : response.statusText);
    }

    if (!validList(data)) {
      throw new Error('Invalid boundaries response');
    }

    await cache.put(
      url,
      new Response(JSON.stringify(data), {
        headers: { 'Content-Type': 'application/json' },
      })
    );

    return data;
  },
  {
    // DBC22-8102: asked for by each page that uses them, so only the first
    // request loads them
    condition(arg, thunkApi) {
      const state = thunkApi.getState().serviceAreaBoundaries;
      return state.status === 'idle' && state.ids.length === 0;
    }
  }
);

const selectStatus = (state) => state.serviceAreaBoundaries.status;

export const slice = createSlice({
  name: 'serviceAreaBoundaries',
  initialState: adapter.getInitialState({
    status: 'idle',
    error: null,
  }),
  reducers: {},

  extraReducers: (builder) => {
    builder
      .addCase(refreshThunk.pending, (state) => {
        state.status = 'pending';
      })
      .addCase(refreshThunk.fulfilled, (state, action) => {
        state.status = 'idle';
        adapter.setAll(state, action.payload);
      })
      .addCase(refreshThunk.rejected, (state, action) => {
        state.status = 'failed';
        state.error = action.error.message ?? 'Unknown Error';
      });
  }
});

export const {
  selectAll: selectAllServiceAreaBoundaryIds,
  selectEntities: selectAllServiceAreaBoundaries,
  selectById: selectServiceAreaBoundaryById,
} = adapter.getSelectors((state) => state.serviceAreaBoundaries);
export {
  isKept as serviceAreaBoundariesKept,
  refreshThunk as refreshServiceAreaBoundaries,
  selectStatus as selectServiceAreaBoundariesStatus,
};

export default slice.reducer;
