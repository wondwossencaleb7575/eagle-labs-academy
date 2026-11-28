'use strict';
// PostgreSQL access. The server is the only database client; browsers never connect to the database.
//
//   await db.many(sql, params)   -> array of rows
//   await db.one(sql, params)    -> first row or null
//   await db.query(sql, params)  -> pg result
//   await db.tx(async q => { await q.one(...); ... })   -> runs everything on one connection inside BEGIN/COMMIT
//
// Values are always sent as parameters ($1, $2...), never pasted into SQL text.
// Every statement names the "academy" schema explicitly, so it is safe behind a transaction-mode connection pooler.
const { Pool, types } = require('pg');
const config = require('./config');

// SQL "date" values (course start dates, deadlines) stay plain "YYYY-MM-DD" strings: no time-zone shifting.
types.setTypeParser(1082, v => v);

function sslOptions() {
  if (config.db.ssl === 'off') return false;
  if (config.db.ssl === 'no-verify') return { rejectUnauthorized: false };
  return config.db.ca ? { ca: config.db.ca, rejectUnauthorized: true } : { rejectUnauthorized: true };
}
// The connection string's own sslmode is ignored on purpose: TLS is configured explicitly above.
const stripSsl = url => url.replace(/([?&])(sslmode|ssl|sslrootcert)=[^&]*/g, '$1').replace(/[?&]+$/, '').replace('?&', '?');

let pool = null;
function getPool() {
  if (pool) return pool;
  if (!config.db.url) throw new Error('DATABASE_URL is not set. See .env.example and docs/DEPLOYMENT.md.');
  pool = new Pool({
    connectionString: stripSsl(config.db.url),
    ssl: sslOptions(),
    max: config.db.poolMax,
    idleTimeoutMillis: 10000,
    connectionTimeoutMillis: 10000,
    application_name: 'eagle-labs-academy',
  });
  pool.on('error', () => {}); // an idle connection dropping must never crash the process; the next query reconnects
  return pool;
}

const wrap = runner => ({
  query: (text, params = []) => runner(text, params),
  many: async (text, params = []) => (await runner(text, params)).rows,
  one: async (text, params = []) => (await runner(text, params)).rows[0] || null,
});

const db = wrap((text, params) => getPool().query(text, params));

db.tx = async fn => {
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const result = await fn(wrap((text, params) => client.query(text, params)));
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch { /* connection already broken */ }
    throw err;
  } finally {
    client.release();
  }
};

db.close = async () => { if (pool) { const p = pool; pool = null; await p.end(); } };
db.sslOptions = sslOptions;
db.stripSsl = stripSsl;

module.exports = db;
