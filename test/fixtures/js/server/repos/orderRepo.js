const { query, transaction } = require('../db');

/**
 * @param {{limit: number, offset: number, status?: string}} page
 * @returns {Promise<object[]>}
 */
async function listOrders(page) {
  const rows = await query('SELECT id, customer_id, status, total FROM orders ORDER BY id LIMIT $1 OFFSET $2', [page.limit, page.offset]);
  return rows.filter((row) => !page.status || row.status === page.status);
}

/**
 * @param {number} id
 * @returns {Promise<object|null>}
 */
async function findOrder(id) {
  const rows = await query('SELECT id, customer_id, status, total FROM orders WHERE id = $1', [id]);
  return rows[0] || null;
}

/**
 * @param {object} order
 * @returns {Promise<object>}
 */
async function insertOrder(order) {
  return transaction(async (client) => {
    const result = await client.query('INSERT INTO orders (customer_id, status) VALUES ($1, $2) RETURNING id', [order.customerId, 'new']);
    for (const line of order.lines) {
      await client.query('INSERT INTO order_lines (order_id, sku, qty) VALUES ($1, $2, $3)', [result.rows[0].id, line.sku, line.qty]);
    }
    return { id: result.rows[0].id, ...order };
  });
}

/**
 * @param {number} id
 * @param {object} changes
 * @returns {Promise<object>}
 */
async function updateOrder(id, changes) {
  const rows = await query('UPDATE orders SET status = $2 WHERE id = $1 RETURNING id, customer_id, status, total', [id, changes.status]);
  return rows[0];
}

/**
 * @param {number} id
 * @returns {Promise<void>}
 */
async function deleteOrder(id) {
  await query('DELETE FROM orders WHERE id = $1', [id]);
}

module.exports = { listOrders, findOrder, insertOrder, updateOrder, deleteOrder };
