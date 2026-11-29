'use strict';
// Every interface key used in templates and code exists in both languages, with the same placeholders.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const flat = (o, p = '', out = {}) => { for (const [k, v] of Object.entries(o)) { const key = p ? `${p}.${k}` : k; if (v && typeof v === 'object' && !Array.isArray(v)) flat(v, key, out); else out[key] = v; } return out; };
const en = flat(JSON.parse(fs.readFileSync(path.join(root, 'locales/en.json'), 'utf8')));
const am = flat(JSON.parse(fs.readFileSync(path.join(root, 'locales/am.json'), 'utf8')));

function files(dir, ext) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(d => (d.isDirectory() ? files(path.join(dir, d.name), ext) : ext.test(d.name) ? [path.join(dir, d.name)] : []));
}

test('both languages define exactly the same keys and placeholders', () => {
  assert.deepEqual(Object.keys(am).sort(), Object.keys(en).sort());
  for (const k of Object.keys(en)) {
    if (typeof en[k] !== 'string') continue;
    const vars = s => (s.match(/\{\w+\}/g) || []).sort();
    assert.deepEqual(vars(am[k]), vars(en[k]), k);
  }
});

test('every literal key used in the code exists', () => {
  const used = new Set();
  for (const f of [...files(path.join(root, 'views'), /\.ejs$/), ...files(path.join(root, 'src'), /\.js$/)]) {
    const s = fs.readFileSync(f, 'utf8');
    for (const m of s.matchAll(/\bt\(\s*'([a-z0-9_.]+)'/g)) used.add(m[1]);
    for (const m of s.matchAll(/'((?:validation|errors|auth|apply|applications|admin|account|teach|contact|builder|assignments|exercises|classes|learn|uploads|notify|announce|playground|payments|certificates|analytics|emails)\.[a-z0-9_.]+)'/g)) used.add(m[1]);
  }
  // Setting names (services/settings.js) look like keys but are not translations.
  const settingKeys = new Set(Object.keys(require('../src/services/settings').DEFINITIONS));
  const missing = [...used].filter(k => !(k in en) && k !== 'a.b' && !settingKeys.has(k));
  assert.deepEqual(missing, []);
});

test('templates never use inline style attributes or inline scripts (blocked by the CSP)', () => {
  for (const f of files(path.join(root, 'views'), /\.ejs$/)) {
    const s = fs.readFileSync(f, 'utf8');
    assert.doesNotMatch(s, /\sstyle="/, f);
    assert.doesNotMatch(s, /<script(?![^>]*\b(src=|type="application\/json"))[^>]*>/, f);
    assert.doesNotMatch(s, /\son[a-z]+="/, f);
  }
});
