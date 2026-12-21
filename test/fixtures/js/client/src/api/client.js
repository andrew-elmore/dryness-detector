const BASE = '/api';

/**
 * Sends a request to the API and returns the JSON body.
 * @param {string} path
 * @param {RequestInit} [init]
 * @returns {Promise<any>}
 */
async function request(path, init = {}) {
  const response = await fetch(`${BASE}${path}`, { headers: { 'Content-Type': 'application/json' }, ...init });
  if (!response.ok) throw new Error(`Request failed: ${response.status}`);
  return response.status === 204 ? null : response.json();
}

export const ordersApi = {
  list: (page) => request(`/orders?limit=${page.limit}&offset=${page.offset}`),
  get: (id) => request(`/orders/${id}`),
  create: (order) => request('/orders', { method: 'POST', body: JSON.stringify(order) }),
  remove: (id) => request(`/orders/${id}`, { method: 'DELETE' }),
};

export const customersApi = {
  list: (page) => request(`/customers?limit=${page.limit}&offset=${page.offset}`),
  get: (id) => request(`/customers/${id}`),
  create: (customer) => request('/customers', { method: 'POST', body: JSON.stringify(customer) }),
};

export const invoicesApi = {
  list: (page) => request(`/invoices?limit=${page.limit}&offset=${page.offset}`),
};
