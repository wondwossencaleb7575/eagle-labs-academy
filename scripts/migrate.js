'use strict';
// Applies migrations/*.sql in file-name order, each in one transaction, exactly once.
// Needs a PRIVILEGED database role (Supabase "postgres"): set MIGRATION_DATABASE_URL. Never run it as academy_app.
const fs = require('fs');
const path = require('path');
const { Client } = require('pg');
const db = require('../src/db');

const DIR = path.join(__dirname, '..', 'migrations');

async function migrate({ url = process.env.MIGRATION_DATABASE_URL, log = console.log } = {}) {
  if (!url) throw new Error('Set MIGRATION_DATABASE_URL to a privileged connection string (see docs/DEPLOYMENT.md).');
  const files = fs.readdirSync(DIR).filter(f => /^\d{4}_[a-z0-9_]+\.sql$/.test(f)).sort();
  const client = new Client({ connectionString: db.stripSsl(url), ssl: db.sslOptions(), application_name: 'eagle-academy-migrate' });
  await client.connect();
  const applied = [];
  try {
    await client.query('select pg_advisory_lock(424242)'); // two simultaneous runs wait for each other
    const exists = (await client.query("select to_regclass('academy.schema_migrations') as t")).rows[0].t;
    const done = new Set(exists ? (await client.query('select version from academy.schema_migrations')).rows.map(r => r.version) : []);
    for (const file of files) {
      const version = file.slice(0, 4);
      if (done.has(version)) continue;
      log(`applying ${file}`);
      try {
        await client.query('begin');
        await client.query(fs.readFileSync(path.join(DIR, file), 'utf8'));
        await client.query('commit');
      } catch (err) {
        await client.query('rollback').catch(() => {});
        throw new Error(`Migration ${file} failed and was rolled back: ${err.message}`);
      }
      applied.push(file);
    }
  } finally {
    await client.query('select pg_advisory_unlock(424242)').catch(() => {});
    await client.end();
  }
  log(applied.length ? `applied ${applied.length} migration(s)` : 'database is up to date');
  return applied;
}

module.exports = { migrate };

if (require.main === module) {
  migrate().catch(err => { console.error(err.message); process.exitCode = 1; });
}
