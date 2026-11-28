'use strict';
// Input normalisation and validation. Every value from a form passes through here before it reaches the database.
// Field errors are i18n keys, collected so a form can show all problems at once.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const EMAIL = /^[^\s@<>()[\]\\,;:"]+@[^\s@<>()[\]\\,;:"]+\.[^\s@<>()[\]\\,;:"]{2,}$/;

const str = v => (typeof v === 'string' ? v : Array.isArray(v) ? String(v[v.length - 1] ?? '') : v == null ? '' : String(v));
// Trim, normalise Unicode (Amharic input can arrive decomposed), drop control characters except newlines and tabs.
const clean = v => str(v).normalize('NFC').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').replace(/\r\n?/g, '\n').trim();
const isUuid = v => typeof v === 'string' && UUID.test(v);

class Form {
  constructor(body = {}) { this.body = body; this.values = {}; this.errors = {}; }
  get ok() { return Object.keys(this.errors).length === 0; }
  fail(field, key) { if (!this.errors[field]) this.errors[field] = key; return this; }

  text(field, { required = false, min = 0, max = 200, multiline = false } = {}) {
    let v = clean(this.body[field]);
    if (!multiline) v = v.replace(/\s+/g, ' ');
    if (!v) { if (required) this.fail(field, 'validation.required'); this.values[field] = null; return null; }
    if (v.length < min) this.fail(field, 'validation.too_short');
    if (v.length > max) this.fail(field, 'validation.too_long');
    this.values[field] = v;
    return v;
  }
  email(field, { required = true } = {}) {
    const v = clean(this.body[field]).toLowerCase();
    if (!v) { if (required) this.fail(field, 'validation.required'); this.values[field] = null; return null; }
    if (v.length > 254 || !EMAIL.test(v)) this.fail(field, 'validation.email');
    this.values[field] = v;
    return v;
  }
  phone(field, { required = false } = {}) {
    const raw = clean(this.body[field]);
    if (!raw) { if (required) this.fail(field, 'validation.required'); this.values[field] = null; return null; }
    const v = raw.replace(/[\s().-]/g, '');
    if (!/^\+?\d{7,15}$/.test(v)) this.fail(field, 'validation.phone');
    this.values[field] = v;
    return v;
  }
  oneOf(field, allowed, { required = true, fallback = null } = {}) {
    const v = clean(this.body[field]);
    if (!v) { if (required && fallback == null) this.fail(field, 'validation.required'); this.values[field] = fallback; return fallback; }
    if (!allowed.includes(v)) { this.fail(field, 'validation.invalid'); this.values[field] = fallback; return fallback; }
    this.values[field] = v;
    return v;
  }
  manyOf(field, allowed, { min = 0 } = {}) {
    const raw = this.body[field];
    const list = (Array.isArray(raw) ? raw : raw == null || raw === '' ? [] : [raw]).map(clean).filter(Boolean);
    const v = [...new Set(list)].filter(x => allowed.includes(x));
    if (v.length !== new Set(list).size) this.fail(field, 'validation.invalid');
    if (v.length < min) this.fail(field, 'validation.required');
    this.values[field] = v;
    return v;
  }
  int(field, { required = false, min = -2147483648, max = 2147483647 } = {}) {
    const raw = clean(this.body[field]);
    if (!raw) { if (required) this.fail(field, 'validation.required'); this.values[field] = null; return null; }
    if (!/^-?\d+$/.test(raw)) { this.fail(field, 'validation.number'); this.values[field] = null; return null; }
    const n = Number(raw);
    if (n < min || n > max) this.fail(field, 'validation.range');
    this.values[field] = n;
    return n;
  }
  money(field, { required = false, max = 10000000 } = {}) {
    const raw = clean(this.body[field]).replace(/,/g, '');
    if (!raw) { if (required) this.fail(field, 'validation.required'); this.values[field] = null; return null; }
    if (!/^\d+(\.\d{1,2})?$/.test(raw) || Number(raw) > max) { this.fail(field, 'validation.money'); this.values[field] = null; return null; }
    this.values[field] = raw;
    return raw;
  }
  bool(field) { const v = ['on', 'true', '1', 'yes'].includes(clean(this.body[field]).toLowerCase()); this.values[field] = v; return v; }
  date(field, { required = false } = {}) {
    const v = clean(this.body[field]);
    if (!v) { if (required) this.fail(field, 'validation.required'); this.values[field] = null; return null; }
    const d = new Date(`${v}T00:00:00Z`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== v) { this.fail(field, 'validation.date'); this.values[field] = null; return null; }
    this.values[field] = v;
    return v;
  }
  time(field, { required = false } = {}) {
    const v = clean(this.body[field]);
    if (!v) { if (required) this.fail(field, 'validation.required'); this.values[field] = null; return null; }
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(v)) { this.fail(field, 'validation.time'); this.values[field] = null; return null; }
    this.values[field] = v;
    return v;
  }
  slug(field, { required = true, max = 80 } = {}) {
    const v = clean(this.body[field]).toLowerCase();
    if (!v) { if (required) this.fail(field, 'validation.required'); this.values[field] = null; return null; }
    if (!SLUG.test(v) || v.length > max) this.fail(field, 'validation.slug');
    this.values[field] = v;
    return v;
  }
  url(field, { required = false } = {}) {
    const v = clean(this.body[field]);
    if (!v) { if (required) this.fail(field, 'validation.required'); this.values[field] = null; return null; }
    // Only https URLs or site-relative paths: blocks javascript:, data: and plain http.
    let ok = false;
    if (/^\/[A-Za-z0-9/_.-]*$/.test(v) && !v.startsWith('//') && !v.includes('..')) ok = true;
    else { try { const u = new URL(v); ok = u.protocol === 'https:' && !u.username && !u.password; } catch { ok = false; } }
    if (!ok || v.length > 500) this.fail(field, 'validation.url');
    this.values[field] = v;
    return v;
  }
  uuid(field, { required = true } = {}) {
    const v = clean(this.body[field]);
    if (!v) { if (required) this.fail(field, 'validation.required'); this.values[field] = null; return null; }
    if (!isUuid(v)) this.fail(field, 'validation.invalid');
    this.values[field] = v;
    return v;
  }
  // One entry per non-empty line, e.g. learning objectives typed into a textarea.
  lines(field, { maxItems = 30, maxLen = 300 } = {}) {
    const v = clean(this.body[field]).split('\n').map(s => s.trim().replace(/^[-*•]\s*/, '')).filter(Boolean);
    if (v.length > maxItems) this.fail(field, 'validation.too_many_items');
    if (v.some(s => s.length > maxLen)) this.fail(field, 'validation.too_long');
    this.values[field] = v;
    return v;
  }
  password(field, { confirmField = null } = {}) {
    const v = str(this.body[field]);
    const problem = passwordProblem(v);
    if (problem) this.fail(field, problem);
    if (confirmField && v !== str(this.body[confirmField])) this.fail(confirmField, 'validation.password_mismatch');
    this.values[field] = v;
    return v;
  }
}

const COMMON = new Set(['password123', '1234567890', 'qwertyuiop', 'password1234', 'letmein1234', 'eaglelabs123', 'ethiopia123', '123456789a']);
function passwordProblem(pw) {
  if (pw.length < 10) return 'validation.password_short';
  if (pw.length > 128) return 'validation.password_long';
  if (!/\p{L}/u.test(pw) || !/\d/.test(pw)) return 'validation.password_mix';
  if (COMMON.has(pw.toLowerCase())) return 'validation.password_common';
  return null;
}

const page = (v, max = 10000) => { const n = Number(v); return Number.isInteger(n) && n >= 1 && n <= max ? n : 1; };

module.exports = { Form, clean, isUuid, passwordProblem, page, SLUG };
