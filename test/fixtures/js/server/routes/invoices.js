const express = require('express');
const { pool } = require('../db');

const router = express.Router();

router.get('/invoices', async (req, res, next) => {
  try {
    const limit = Number(req.query.limit) || 20;
    const offset = Number(req.query.offset) || 0;
    const result = await pool.query('SELECT id, order_id, amount, paid FROM invoices ORDER BY id');
    const page = result.rows.slice(offset, offset + limit);
    res.json({ data: page.filter((row) => req.query.unpaid !== 'true' || !row.paid), count: page.length });
  } catch (error) {
    next(error);
  }
});

router.post('/invoices', async (req, res, next) => {
  try {
    const result = await pool.query('INSERT INTO invoices (order_id, amount) VALUES ($1, $2) RETURNING id, order_id, amount, paid', [req.body.orderId, req.body.amount]);
    const row = result.rows[0];
    res.status(201).json({ id: row.id, orderId: row.order_id, amount: Number(row.amount), paid: row.paid });
  } catch (error) {
    next(error);
  }
});

module.exports = router;
