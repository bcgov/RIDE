import { createAsyncThunk, createEntityAdapter, createSlice } from '@reduxjs/toolkit';

import { API_HOST } from '../env.js';

import client from './client.js';

/* DBC22-7831: avalanche areas set up in Map Setup */

const adapter = createEntityAdapter({
  sortComparer: (a, b) => { return b.name.toLowerCase() < a.name.toLowerCase() ? 1 : -1; }
})

const refreshThunk = createAsyncThunk(
  'avalancheAreas/refresh',
  async () => {
    const response = await client.get(`${API_HOST}/api/avalanche-areas`);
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
    try {
      const response = await client.get(`${API_HOST}/api/avalanche-areas/${id}`);
      return response.data;
    } catch (err) {
      return thunkApi.rejectWithValue(err);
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

const selectStatus = (state) => state.avalancheAreas.status;
const selectError = (state) => state.avalancheAreas.error;
const writeStatus = (state) => state.avalancheAreas.writeStatus;

export const slice = createSlice({
  name: 'avalancheAreas',
  initialState: adapter.getInitialState({
    status: 'idle',
    writeStatus: 'idle',
    error: null,
  }),
  reducers: {},

  extraReducers: (builder) => {
    builder
      .addCase(fetchOneThunk.fulfilled, (state, action) => {
        adapter.setOne(state, action.payload);
      })
      .addCase(fetchOneThunk.rejected, (state, action) => {
        // deleted elsewhere
        if (action.payload?.status === 404) { adapter.removeOne(state, action.meta.arg); }
      })

      .addCase(addOrUpdateThunk.pending, (state) => { state.writeStatus = 'pending'; })
      .addCase(addOrUpdateThunk.fulfilled, (state, action) => {
        state.writeStatus = 'idle';
        adapter.setOne(state, action.payload);
      })
      .addCase(addOrUpdateThunk.rejected, (state) => { state.writeStatus = 'idle'; })

      .addCase(deleteThunk.pending, (state) => { state.writeStatus = 'pending'; })
      .addCase(deleteThunk.fulfilled, (state, action) => {
        state.writeStatus = 'idle';
        adapter.removeOne(state, action.payload.id)
      })
      .addCase(deleteThunk.rejected, (state) => { state.writeStatus = 'idle'; })

      .addCase(refreshThunk.pending, (state) => { state.status = 'pending'; })
      .addCase(refreshThunk.fulfilled, (state, action) => {
        state.status = 'idle';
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
  selectError as selectAvalancheAreasError,
  refreshThunk as refreshAvalancheAreas,
  fetchOneThunk as fetchAvalancheArea,
  addOrUpdateThunk as addOrUpdateAvalancheArea,
  deleteThunk as deleteAvalancheArea,
};

export default slice.reducer;
