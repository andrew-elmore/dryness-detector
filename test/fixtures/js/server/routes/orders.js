const express = require('express');
const orders = require('../repos/orderRepo');
const { validateOrder } = require('../validators');

const router = express.Router();

/**
 * @param {object} row
 * @returns {object}
 */
function toOrderView(row) {
  return { id: row.id, customerId: row.customer_id, status: row.status, total: Number(row.total) };
}

router.get('/orders', async (req, res, next) => {
  try {
    const limit = Number(req.query.limit) || 20;
    const offset = Number(req.query.offset) || 0;
    const rows = await orders.listOrders({ limit, offset, status: req.query.status });
    res.json({ items: rows.map(toOrderView), limit, offset });
  } catch (error) {
    next(error);
  }
});

router.get('/orders/:id', async (req, res, next) => {
  try {
    const row = await orders.findOrder(Number(req.params.id));
    if (!row) {
      res.status(404).json({ error: 'order not found' });
      return;
    }
    res.json(toOrderView(row));
  } catch (error) {
    next(error);
  }
});

router.post('/orders', async (req, res, next) => {
  try {
    const body = validateOrder(req.body);
    const created = await orders.insertOrder(body);
    res.status(201).json(toOrderView({ id: created.id, customer_id: created.customerId, status: 'new', total: 0 }));
  } catch (error) {
    next(error);
  }
});

router.patch('/orders/:id', async (req, res, next) => {
  try {
    if (typeof req.body.status !== 'string') {
      res.status(400).json({ error: 'status is required' });
      return;
    }
    const row = await orders.updateOrder(Number(req.params.id), { status: req.body.status });
    res.json(toOrderView(row));
  } catch (error) {
    next(error);
  }
});

router.delete('/orders/:id', async (req, res) => {
  try {
    await orders.deleteOrder(Number(req.params.id));
  } catch (error) {
  }
  res.status(204).end();
});

module.exports = router;
