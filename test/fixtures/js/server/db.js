const { Pool } = require('pg');

const pool = new Pool({ connectionString: process.env.DATABASE_URL });

/**
 * Runs one SQL statement and returns its rows.
 * @param {string} sql
 * @param {unknown[]} params
 * @returns {Promise<object[]>}
 */
async function query(sql, params = []) {
  const result = await pool.query(sql, params);
  return result.rows;
}

/**
 * Runs work inside one transaction.
 * @param {(client: object) => Promise<unknown>} work
 * @returns {Promise<unknown>}
 */
async function transaction(work) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const value = await work(client);
    await client.query('COMMIT');
    return value;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

module.exports = { pool, query, transaction };
