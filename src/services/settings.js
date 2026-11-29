'use strict';
// Platform settings managed by administrators (Settings in the admin area). Every key is declared here with its type,
// limits and default, values are validated before they are stored, and every change is audited with old and new
// values. Secrets (API keys, SMTP passwords, database URLs) are NOT settings: they stay in environment variables.
const db = require('../db');
const config = require('../config');
const { clean } = require('../lib/validate');

const TIMEZONES = ['Africa/Addis_Ababa', 'Africa/Nairobi', 'UTC', 'Europe/London', 'America/New_York'];
const CURRENCIES = ['ETB', 'USD'];

// type: text | longtext | email | phone | int | bool | choice | multi
const DEFINITIONS = {
  'academy.name': { group: 'academy', type: 'text', max: 80, default: 'Eagle Labs Academy', required: true },
  'academy.legal_name': { group: 'academy', type: 'text', max: 120, default: '' },
  'academy.tin': { group: 'academy', type: 'text', max: 40, default: '' },
  'contact.email': { group: 'academy', type: 'email', default: config.contactEmail },
  'contact.phone': { group: 'academy', type: 'phone', default: '' },
  'contact.address': { group: 'academy', type: 'longtext', max: 400, default: '' },
  'site.timezone': { group: 'academy', type: 'choice', choices: TIMEZONES, default: 'Africa/Addis_Ababa' },

  'payments.currencies': { group: 'payments', type: 'multi', choices: CURRENCIES, default: ['ETB'], required: true },
  'payments.receipt_max_age_days': { group: 'payments', type: 'int', min: 1, max: 365, default: 45 },
  'payments.receipt_note': { group: 'payments', type: 'longtext', max: 600, default: '' },
  'payments.reminder_days': { group: 'payments', type: 'int', min: 0, max: 30, default: 5 },
  'payments.chapa_enabled': { group: 'payments', type: 'bool', default: false },

  'enrollment.auto_approve': { group: 'enrollment', type: 'bool', default: false },

  'certificates.issuer_line': { group: 'certificates', type: 'text', max: 120, default: 'Eagle Labs Academy' },
  'certificates.signatory_name': { group: 'certificates', type: 'text', max: 120, default: '' },
  'certificates.signatory_title': { group: 'certificates', type: 'text', max: 120, default: '' },

  'email.from_name': { group: 'email', type: 'text', max: 80, default: 'Eagle Labs Academy' },
  'email.footer': { group: 'email', type: 'longtext', max: 600, default: '' },
};
const GROUPS = ['academy', 'payments', 'enrollment', 'certificates', 'email'];

let cache = null, cachedAt = 0;
const TTL = 30e3;

async function load() {
  if (cache && Date.now() - cachedAt < TTL) return cache;
  const rows = await db.many(`select key, value from academy.settings`);
  const out = {};
  for (const [k, d] of Object.entries(DEFINITIONS)) out[k] = d.default;
  for (const r of rows) if (DEFINITIONS[r.key]) out[r.key] = r.value;
  cache = out; cachedAt = Date.now();
  return out;
}
const get = async key => (await load())[key];
const all = () => load();
const invalidate = () => { cache = null; };

// Validates a form body for one group. Returns { values, errors } (errors keyed by setting key).
function validate(group, body) {
  const values = {}, errors = {};
  for (const [key, d] of Object.entries(DEFINITIONS)) {
    if (d.group !== group) continue;
    const field = key.replace('.', '__');
    const raw = body[field];
    if (d.type === 'bool') { values[key] = ['on', 'true', '1', 'yes'].includes(clean(raw).toLowerCase()); continue; }
    if (d.type === 'multi') {
      const list = [].concat(raw ?? []).map(clean).filter(v => d.choices.includes(v));
      if (d.required && !list.length) errors[key] = 'validation.required';
      values[key] = [...new Set(list)];
      continue;
    }
    const v = clean(raw);
    if (!v) { if (d.required) errors[key] = 'validation.required'; values[key] = d.type === 'int' ? d.default : ''; continue; }
    if (d.type === 'int') {
      if (!/^\d+$/.test(v) || Number(v) < d.min || Number(v) > d.max) errors[key] = 'validation.range';
      values[key] = Number(v);
    } else if (d.type === 'choice') {
      if (!d.choices.includes(v)) errors[key] = 'validation.invalid';
      values[key] = v;
    } else if (d.type === 'email') {
      if (!/^[^\s@<>()[\]\\,;:"]+@[^\s@<>()[\]\\,;:"]+\.[^\s@<>()[\]\\,;:"]{2,}$/.test(v) || v.length > 254) errors[key] = 'validation.email';
      values[key] = v.toLowerCase();
    } else if (d.type === 'phone') {
      if (!/^\+?[0-9 ()-]{7,20}$/.test(v)) errors[key] = 'validation.phone';
      values[key] = v;
    } else {
      const max = d.max || 200;
      if (v.length > max) errors[key] = 'validation.too_long';
      values[key] = d.type === 'longtext' ? v : v.replace(/\s+/g, ' ');
    }
  }
  return { values, errors };
}

// Stores validated values; audits each change with before/after.
async function save(actor, values, { audit, req }) {
  const before = await load();
  const changed = {};
  await db.tx(async q => {
    for (const [key, value] of Object.entries(values)) {
      if (!DEFINITIONS[key]) continue;
      if (JSON.stringify(before[key]) === JSON.stringify(value)) continue;
      await q.query(
        `insert into academy.settings (key, value, updated_by) values ($1, $2, $3)
         on conflict (key) do update set value = excluded.value, updated_by = excluded.updated_by, updated_at = now()`,
        [key, JSON.stringify(value), actor.id]);
      changed[key] = { from: before[key], to: value };
    }
    if (Object.keys(changed).length) await audit(q, req, 'settings.update', 'settings', Object.keys(changed).join(','), changed);
  });
  invalidate();
  return changed;
}

module.exports = { DEFINITIONS, GROUPS, TIMEZONES, CURRENCIES, get, all, validate, save, invalidate };
