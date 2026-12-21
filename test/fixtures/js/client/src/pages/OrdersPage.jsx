import React, { useEffect } from 'react';
import { useDispatch, useSelector } from 'react-redux';
import { loadOrders } from '../store/ordersSlice';

/**
 * Lists the first page of orders from the store.
 * @returns {JSX.Element}
 */
export default function OrdersPage() {
  const dispatch = useDispatch();
  const { items, isLoading, error } = useSelector((state) => state.orders);
  useEffect(() => {
    dispatch(loadOrders({ limit: 20, offset: 0 }));
  }, [dispatch]);
  if (isLoading) return <p>Loading orders</p>;
  if (error) return <p className="error">{error}</p>;
  return (
    <ul>
      {items.map((order) => (
        <li key={order.id}>
          #{order.id} {order.status} {order.total}
        </li>
      ))}
    </ul>
  );
}
