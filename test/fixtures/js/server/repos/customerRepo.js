const { query } = require('../db');

/**
 * @param {{limit: number, offset: number}} page
 * @returns {Promise<object[]>}
 */
async function listCustomers(page) {
  return query('SELECT id, name, email FROM customers ORDER BY name LIMIT $1 OFFSET $2', [page.limit, page.offset]);
}

/**
 * @param {number} id
 * @returns {Promise<object|null>}
 */
async function findCustomer(id) {
  const rows = await query('SELECT id, name, email, password_hash FROM customers WHERE id = $1', [id]);
  return rows[0] || null;
}

/**
 * @param {object} customer
 * @returns {Promise<object>}
 */
async function insertCustomer(customer) {
  const rows = await query('INSERT INTO customers (name, email) VALUES ($1, $2) RETURNING id, name, email', [customer.name, customer.email]);
  return rows[0];
}

module.exports = { listCustomers, findCustomer, insertCustomer };
