'use strict';
// Test harness: a throw-away PostgreSQL database, the real migrations, the real app on a random port,
// and a small browser-like HTTP client (cookie jar + CSRF token from the csrf cookie).
//
// Needs TEST_DATABASE_URL (the database to wipe; the app connects to it as academy_app) and
// TEST_ADMIN_DATABASE_URL (a privileged connection to the same database, used to run migrations).
// Defaults match a local PostgreSQL started for development (see docs/TESTING.md).
const { Client } = require('pg');

const ADMIN_URL = process.env.TEST_ADMIN_DATABASE_URL || 'postgresql://postgres@localhost:5432/academy_test?host=/tmp';
const APP_PASSWORD = 'test-app-password';
const APP_URL = process.env.TEST_DATABASE_URL || 'postgresql://academy_app:test-app-password@localhost:5432/academy_test';

Object.assign(process.env, {
  NODE_ENV: 'test',
  APP_SECRET: 'test-secret-test-secret-test-secret-0123456789',
  DATABASE_URL: APP_URL,
  DATABASE_SSL: 'off',
  REQUIRE_EMAIL_VERIFICATION: 'true',
  STAFF_INBOX: 'staff@academy.test',
  CRON_SECRET: 'test-cron-secret',
  APP_URL: 'http://academy.test',
  TRUST_PROXY: '1', // each test Browser presents its own client address, like separate real visitors
  STORAGE_DRIVER: 'local',
  STORAGE_DIR: require('path').join(require('os').tmpdir(), `academy-test-storage-${process.pid}`),
});

const { migrate } = require('../scripts/migrate');
const db = require('../src/db');
const { createApp } = require('../src/app');
const { outbox } = require('../src/services/mailer');
const { hashPassword } = require('../src/lib/crypto');

async function resetDatabase() {
  const c = new Client({ connectionString: ADMIN_URL });
  await c.connect();
  try {
    await c.query('drop schema if exists academy cascade');
  } finally { await c.end(); }
  await migrate({ url: ADMIN_URL, log: () => {} });
  const c2 = new Client({ connectionString: ADMIN_URL });
  await c2.connect();
  try { await c2.query(`alter role academy_app with password '${APP_PASSWORD}'`); } finally { await c2.end(); }
}

async function startApp() {
  const app = createApp();
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  return { base, close: () => new Promise(r => server.close(r)) };
}

let ipSeq = 1;
class Browser {
  constructor(base) { this.base = base; this.jar = new Map(); this.ip = `10.${(ipSeq >> 16) & 255}.${(ipSeq >> 8) & 255}.${ipSeq++ & 255}`; }
  get csrf() { return this.jar.get('csrf'); }
  cookieHeader() { return [...this.jar].map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('; '); }
  store(res) {
    for (const line of res.headers.getSetCookie()) {
      const [pair, ...attrs] = line.split(';');
      const i = pair.indexOf('=');
      const name = pair.slice(0, i).trim(), value = decodeURIComponent(pair.slice(i + 1).trim());
      if (attrs.some(a => /max-age=0/i.test(a.trim())) || value === '') this.jar.delete(name); else this.jar.set(name, value);
    }
  }
  async request(method, path, { form, headers = {}, csrf = true } = {}) {
    let body;
    const h = { cookie: this.cookieHeader(), 'x-forwarded-for': this.ip, ...headers };
    if (form) {
      const data = new URLSearchParams();
      if (csrf && this.csrf && form._csrf === undefined) data.append('_csrf', this.csrf);
      for (const [k, v] of Object.entries(form)) for (const x of [].concat(v)) if (x !== undefined && x !== null) data.append(k, String(x));
      body = data.toString();
      h['content-type'] = 'application/x-www-form-urlencoded';
    }
    const res = await fetch(this.base + path, { method, headers: h, body, redirect: 'manual' });
    this.store(res);
    const text = await res.text();
    return { status: res.status, location: res.headers.get('location'), text, headers: res.headers };
  }
  // multipart/form-data with files: files = [{ field, name, content (Buffer|string), type }]
  async upload(path, fields = {}, files = []) {
    if (!this.csrf) await this.get('/en');
    const fd = new FormData();
    fd.append('_csrf', this.csrf);
    for (const [k, v] of Object.entries(fields)) for (const x of [].concat(v)) if (x !== undefined && x !== null) fd.append(k, String(x));
    for (const f of files) fd.append(f.field, new Blob([f.content], { type: f.type || 'application/octet-stream' }), f.name);
    const res = await fetch(this.base + path, { method: 'POST', headers: { cookie: this.cookieHeader(), 'x-forwarded-for': this.ip }, body: fd, redirect: 'manual' });
    this.store(res);
    return { status: res.status, location: res.headers.get('location'), text: await res.text(), headers: res.headers };
  }
  async raw(path) {
    const res = await fetch(this.base + path, { headers: { cookie: this.cookieHeader(), 'x-forwarded-for': this.ip }, redirect: 'manual' });
    return { status: res.status, headers: res.headers, body: Buffer.from(await res.arrayBuffer()), location: res.headers.get('location') };
  }
  // GET first so a csrf cookie exists, like a real visit to the form page.
  get(path, opts) { return this.request('GET', path, opts); }
  async post(path, form = {}, opts = {}) {
    if (!this.csrf) await this.get('/en');
    return this.request('POST', path, { form, ...opts });
  }
}

let counter = 0;
const uniqueEmail = prefix => `${prefix}-${Date.now()}-${++counter}@example.com`;
const PASSWORD = 'Correct-Horse-42';

async function registerStudent(base, { email = uniqueEmail('student'), name = 'Test Student', verify = true } = {}) {
  const b = new Browser(base);
  await b.get('/en/register');
  const res = await b.post('/en/register', { full_name: name, email, password: PASSWORD, password_confirm: PASSWORD, accept_terms: 'yes' });
  if (res.status !== 303) throw new Error(`registration failed: ${res.status} ${res.text.slice(0, 300)}`);
  if (verify) await db.query(`update academy.users set email_verified_at = now() where email = $1`, [email]);
  const user = await db.one(`select id from academy.users where email = $1`, [email]);
  return { browser: b, email, id: user.id };
}

// Creates a user directly in the database with the given roles (used for staff accounts) and signs them in.
async function staff(base, roles, { email = uniqueEmail(roles.join('-')), name = 'Staff Member' } = {}) {
  const u = await db.one(
    `insert into academy.users (email, full_name, password_hash, email_verified_at) values ($1, $2, $3, now()) returning id`,
    [email, name, await hashPassword(PASSWORD)]);
  for (const r of roles) await db.query(`insert into academy.user_roles (user_id, role) values ($1, $2)`, [u.id, r]);
  if (roles.includes('instructor')) await db.query(`insert into academy.instructor_profiles (user_id) values ($1)`, [u.id]);
  const b = new Browser(base);
  await b.get('/en/login');
  const res = await b.post('/en/login', { email, password: PASSWORD });
  if (res.status !== 303) throw new Error(`staff login failed: ${res.status}`);
  return { browser: b, email, id: u.id };
}

const lastMailTo = to => [...outbox].reverse().find(m => m.to === to);
const linkIn = msg => (msg.text.match(/https?:\/\/\S+/) || [])[0];
const pathOf = url => { const u = new URL(url); return u.pathname + u.search; };

async function createOpenCohort({ slug = 'python-programming', capacity = 2, name = 'Test intake' } = {}) {
  const c = await db.one(`select id from academy.courses where slug = $1`, [slug]);
  const co = await db.one(
    `insert into academy.cohorts (course_id, name, starts_on, capacity, enrollment_status, status)
     values ($1, $2, current_date + 30, $3, 'open', 'planned') returning id`, [c.id, name, capacity]);
  return { courseId: c.id, cohortId: co.id };
}

// A student with an ACTIVE enrollment in a fresh open cohort of the given course (set directly in the database).
async function activeStudent(base, cohortId, courseId, opts = {}) {
  const s = await registerStudent(base, opts);
  const e = await db.one(`insert into academy.enrollments (user_id, cohort_id, course_id, status) values ($1, $2, $3, 'active') returning id`, [s.id, cohortId, courseId]);
  return { ...s, enrollmentId: e.id };
}

module.exports = {
  activeStudent,
  resetDatabase, startApp, Browser, db, outbox, registerStudent, staff, uniqueEmail, PASSWORD, lastMailTo, linkIn, pathOf, createOpenCohort,
};
