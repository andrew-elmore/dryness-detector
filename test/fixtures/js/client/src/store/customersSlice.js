import { createSlice, createAsyncThunk } from '@reduxjs/toolkit';
import { customersApi } from '../api/client';

export const loadCustomers = createAsyncThunk('customers/load', async (page) => {
  const body = await customersApi.list(page);
  return body.items;
});

const customersSlice = createSlice({
  name: 'customers',
  initialState: { items: [], fetching: false, failure: null },
  reducers: {},
  extraReducers: (builder) => {
    builder
      .addCase(loadCustomers.pending, (state) => {
        state.fetching = true;
        state.failure = null;
      })
      .addCase(loadCustomers.fulfilled, (state, action) => {
        state.fetching = false;
        state.items = action.payload;
      })
      .addCase(loadCustomers.rejected, (state, action) => {
        state.fetching = false;
        state.failure = action.error.message;
      });
  },
});

export default customersSlice.reducer;
