const express = require('express');
const orders = require('./routes/orders');
const customers = require('./routes/customers');
const invoices = require('./routes/invoices');
const { ValidationError } = require('./validators');

const app = express();
app.use(express.json());
app.use('/api', orders);
app.use('/api', customers);
app.use('/api', invoices);

app.use((error, req, res, next) => {
  if (error instanceof ValidationError) {
    res.status(400).json({ error: error.message, problems: error.problems });
    return;
  }
  console.error(error);
  res.status(500).json({ error: 'internal error' });
});

app.listen(Number(process.env.PORT) || 3000);
