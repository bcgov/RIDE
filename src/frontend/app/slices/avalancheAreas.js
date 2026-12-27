import { createAsyncThunk, createEntityAdapter, createSlice } from '@reduxjs/toolkit';

import { API_HOST } from '../env.js';

import client from './client.js';

/* DBC22-7831: avalanche areas set up in Map Setup */

const adapter = createEntityAdapter({
  sortComparer: (a, b) => { return b.name.toLowerCase() < a.name.toLowerCase() ? 1 : -1; }
})

const refreshThunk = createAsyncThunk(
  'avalancheAreas/refresh',
  async (arg, thunkApi) => {
    // a save or delete that lands meanwhile may be missing: read the list again
    const writes = () => thunkApi.getState().avalancheAreas.writes;
    let response;
    for (let attempt = 0; attempt < 3; attempt++) {
      const before = writes();
      response = await client.get(`${API_HOST}/api/avalanche-areas`);
      if (writes() === before) { break; }
    }
    return response.data;
  },
  {
    condition(arg, thunkApi) { return selectStatus(thunkApi.getState()) === 'idle'; }
  }
);

// one area, read again so its lock is current; not while a write is running
const fetchOneThunk = createAsyncThunk(
  'avalancheAreas/fetchOne',
  async (id, thunkApi) => {
    // the answer is dropped if a write finishes first
    const { writes } = thunkApi.getState().avalancheAreas;
    try {
      const response = await client.get(`${API_HOST}/api/avalanche-areas/${id}`);
      return thunkApi.fulfillWithValue(response.data, { writes });
    } catch (err) {
      return thunkApi.rejectWithValue(err, { writes });
    }
  },
  {
    condition(arg, thunkApi) { return writeStatus(thunkApi.getState()) === 'idle'; }
  }
);

const addOrUpdateThunk = createAsyncThunk(
  'avalancheAreas/addOrUpdate',
  async (area, thunkApi) => {
    try {
      let response;
      if (area.id) {
        response = await client.patch(`${API_HOST}/api/avalanche-areas/${area.id}`, area);
      } else {
        response = await client.post(`${API_HOST}/api/avalanche-areas`, area);
      }
      return response.data;
    } catch (err) {
      return thunkApi.rejectWithValue(err);
    }
  },
  {
    condition(arg, thunkApi) { return writeStatus(thunkApi.getState()) === 'idle'; }
  }
);

const deleteThunk = createAsyncThunk(
  'avalancheAreas/delete',
  async (id, thunkApi) => {
    try {
      await client.delete(`${API_HOST}/api/avalanche-areas/${id}`);
      return { id };
    } catch (err) {
      return thunkApi.rejectWithValue(err);
    }
  },
  {
    condition(arg, thunkApi) { return writeStatus(thunkApi.getState()) === 'idle'; }
  }
);

// deleted elsewhere; counted as a write so an earlier read can't bring it back
const removeDeleted = (state, id) => {
  state.writes += 1;
  adapter.removeOne(state, id);
};

const selectStatus = (state) => state.avalancheAreas.status;
const selectLoaded = (state) => state.avalancheAreas.loaded;
const selectError = (state) => state.avalancheAreas.error;
const writeStatus = (state) => state.avalancheAreas.writeStatus;

export const slice = createSlice({
  name: 'avalancheAreas',
  initialState: adapter.getInitialState({
    status: 'idle',
    writeStatus: 'idle',
    loaded: false,
    writes: 0,
    error: null,
  }),
  reducers: {},

  extraReducers: (builder) => {
    builder
      .addCase(fetchOneThunk.fulfilled, (state, action) => {
        if (action.meta.writes !== state.writes) { return; }
        adapter.setOne(state, action.payload);
      })
      .addCase(fetchOneThunk.rejected, (state, action) => {
        if (action.meta.writes !== state.writes) { return; }
        // deleted elsewhere
        if (action.payload?.status === 404) { removeDeleted(state, action.meta.arg); }
      })

      .addCase(addOrUpdateThunk.pending, (state) => { state.writeStatus = 'pending'; })
      .addCase(addOrUpdateThunk.fulfilled, (state, action) => {
        state.writeStatus = 'idle';
        state.writes += 1;
        adapter.setOne(state, action.payload);
      })
      .addCase(addOrUpdateThunk.rejected, (state, action) => {
        state.writeStatus = 'idle';
        if (action.payload?.status === 404) { removeDeleted(state, action.meta.arg.id); }
      })

      .addCase(deleteThunk.pending, (state) => { state.writeStatus = 'pending'; })
      .addCase(deleteThunk.fulfilled, (state, action) => {
        state.writeStatus = 'idle';
        state.writes += 1;
        adapter.removeOne(state, action.payload.id)
      })
      .addCase(deleteThunk.rejected, (state, action) => {
        state.writeStatus = 'idle';
        if (action.payload?.status === 404) { removeDeleted(state, action.meta.arg); }
      })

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

export const {
  selectAll: selectAllAvalancheAreas,
  selectById: selectAvalancheAreaById,
  selectIds: selectAvalancheAreaIds,
} = adapter.getSelectors((state) => state.avalancheAreas);
export {
  selectStatus as selectAvalancheAreasStatus,
  selectLoaded as selectAvalancheAreasLoaded,
  selectError as selectAvalancheAreasError,
  refreshThunk as refreshAvalancheAreas,
  fetchOneThunk as fetchAvalancheArea,
  addOrUpdateThunk as addOrUpdateAvalancheArea,
  deleteThunk as deleteAvalancheArea,
};

export default slice.reducer;
