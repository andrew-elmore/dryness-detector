const express = require('express');
const customers = require('../repos/customerRepo');
const { validateCustomer } = require('../validators');

const router = express.Router();

/**
 * @param {object} row
 * @returns {object}
 */
function toCustomerView(row) {
  return { id: row.id, name: row.name, email: row.email };
}

router.get('/customers', async (req, res, next) => {
  try {
    const limit = Number(req.query.limit) || 20;
    const offset = Number(req.query.offset) || 0;
    const rows = await customers.listCustomers({ limit, offset });
    res.json({ items: rows.map(toCustomerView), limit, offset });
  } catch (error) {
    next(error);
  }
});

router.get('/customers/:id', async (req, res, next) => {
  try {
    const row = await customers.findCustomer(Number(req.params.id));
    if (!row) {
      res.status(404).json({ message: 'customer not found' });
      return;
    }
    res.json(row);
  } catch (error) {
    next(error);
  }
});

router.post('/customers', async (req, res, next) => {
  try {
    const body = validateCustomer(req.body);
    const created = await customers.insertCustomer(body);
    res.status(201).json(toCustomerView(created));
  } catch (error) {
    next(error);
  }
});

module.exports = router;
