import { configureStore } from '@reduxjs/toolkit';
import orders from './ordersSlice';
import customers from './customersSlice';

export const store = configureStore({ reducer: { orders, customers } });
