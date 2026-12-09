const { Pool, types } = require('pg');

// NUMERIC -> JS number (amounts here are well within float precision)
types.setTypeParser(1700, (v) => (v === null ? null : parseFloat(v)));
// BIGINT (COUNT(*)) -> number
types.setTypeParser(20, (v) => (v === null ? null : parseInt(v, 10)));
// DATE -> keep as 'YYYY-MM-DD' string, avoids timezone shifts
types.setTypeParser(1082, (v) => v);

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_SSL === 'true' ? { rejectUnauthorized: false } : undefined,
});

async function query(text, params) {
  const res = await pool.query(text, params);
  return res;
}

async function one(text, params) {
  const res = await pool.query(text, params);
  return res.rows[0] || null;
}

async function many(text, params) {
  const res = await pool.query(text, params);
  return res.rows;
}

// Run fn(client) inside a transaction
async function tx(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

module.exports = { pool, query, one, many, tx };
