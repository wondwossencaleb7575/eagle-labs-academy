'use strict';
// The Supabase setup file (deploy/1-database-setup.sql) must contain exactly the current migrations.
// If this fails, run scripts/build-setup-sql.sh and commit the result.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

test('deploy/1-database-setup.sql is up to date with migrations/', () => {
  const file = path.join(__dirname, '..', 'deploy', '1-database-setup.sql');
  const before = fs.readFileSync(file, 'utf8');
  const migrations = fs.readdirSync(path.join(__dirname, '..', 'migrations')).filter(f => /^\d{4}_.*\.sql$/.test(f));
  for (const m of migrations) assert.ok(before.includes(`-- ============================== ${m} ==============================`), `${m} missing from the setup file`);
  assert.match(before, /^-- Eagle Labs Academy/);
  assert.match(before.trim(), /commit;$/);
  execFileSync(path.join(__dirname, '..', 'scripts', 'build-setup-sql.sh'));
  assert.equal(fs.readFileSync(file, 'utf8'), before, 'regenerated file differs: run scripts/build-setup-sql.sh and commit');
});

test('vercel.json pins the function region and bundles the PDF fonts', () => {
  const v = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'vercel.json'), 'utf8'));
  assert.deepEqual(v.regions, ['fra1']);
  assert.match(v.functions['api/index.js'].includeFiles, /assets/);
  for (const f of ['geist-latin.ttf', 'geist-mono-latin.ttf', 'noto-sans-ethiopic.ttf']) assert.ok(fs.existsSync(path.join(__dirname, '..', 'assets', 'fonts', f)), f);
});
