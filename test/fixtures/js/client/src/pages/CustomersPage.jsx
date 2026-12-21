import React, { useEffect } from 'react';
import { useDispatch, useSelector } from 'react-redux';
import { loadCustomers } from '../store/customersSlice';

/**
 * Lists the first page of customers from the store.
 * @returns {JSX.Element}
 */
export default function CustomersPage() {
  const dispatch = useDispatch();
  const { items, fetching, failure } = useSelector((state) => state.customers);
  useEffect(() => {
    dispatch(loadCustomers({ limit: 20, offset: 0 }));
  }, [dispatch]);
  if (fetching) return <p>Loading customers</p>;
  if (failure) return <p className="error">{failure}</p>;
  return (
    <ul>
      {items.map((customer) => (
        <li key={customer.id}>
          {customer.name} {customer.email}
        </li>
      ))}
    </ul>
  );
}
