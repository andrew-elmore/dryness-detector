import React, { useState } from 'react';
import { customersApi } from '../api/client';

/**
 * A form that creates a customer.
 * @param {{onCreated: (customer: object) => void}} props
 * @returns {JSX.Element}
 */
export default function NewCustomerForm({ onCreated }) {
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [error, setError] = useState(null);
  const submit = async (event) => {
    event.preventDefault();
    try {
      onCreated(await customersApi.create({ name, email }));
    } catch (failure) {
      setError(failure.message);
    }
  };
  return (
    <form onSubmit={submit}>
      <input value={name} onChange={(event) => setName(event.target.value)} />
      <input value={email} onChange={(event) => setEmail(event.target.value)} />
      {error && <p className="error">{error}</p>}
      <button type="submit">Add customer</button>
    </form>
  );
}
