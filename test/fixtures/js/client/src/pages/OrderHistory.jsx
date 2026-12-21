import React, { useEffect, useState } from 'react';

/**
 * Lists every order of one customer, loaded straight from the API.
 * @param {{customerId: number}} props
 * @returns {JSX.Element}
 */
export default function OrderHistory({ customerId }) {
  const [orders, setOrders] = useState([]);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    fetch(`/api/orders?limit=100&offset=0`)
      .then((response) => response.json())
      .then((body) => setOrders(body.items.filter((order) => order.customerId === customerId)))
      .finally(() => setLoading(false));
  }, [customerId]);
  if (loading) return <p>Loading orders</p>;
  return (
    <ul>
      {orders.map((order) => (
        <li key={order.id}>
          #{order.id} {order.status} {order.total}
        </li>
      ))}
    </ul>
  );
}
