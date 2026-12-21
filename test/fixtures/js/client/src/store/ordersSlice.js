import { createSlice, createAsyncThunk } from '@reduxjs/toolkit';
import { ordersApi } from '../api/client';

export const loadOrders = createAsyncThunk('orders/load', async (page) => {
  const body = await ordersApi.list(page);
  return body.items;
});

export const createOrder = createAsyncThunk('orders/create', async (order) => ordersApi.create(order));

const ordersSlice = createSlice({
  name: 'orders',
  initialState: { items: [], isLoading: false, error: null },
  reducers: {},
  extraReducers: (builder) => {
    builder
      .addCase(loadOrders.pending, (state) => {
        state.isLoading = true;
        state.error = null;
      })
      .addCase(loadOrders.fulfilled, (state, action) => {
        state.isLoading = false;
        state.items = action.payload;
      })
      .addCase(loadOrders.rejected, (state, action) => {
        state.isLoading = false;
        state.error = action.error.message;
      })
      .addCase(createOrder.fulfilled, (state, action) => {
        state.items.push(action.payload);
      });
  },
});

export default ordersSlice.reducer;
