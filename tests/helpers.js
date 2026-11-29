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

// One of everything for the learning platform, created through the real forms: a published module and lesson with a
// file, an assignment with a submission, an exercise (choice + code) with an attempt, generated class sessions and an
// announcement. Returns signed-in admin/teacher/student and the ids.
async function seedLearning(base) {
  const PDF = Buffer.from('%PDF-1.4\n%%EOF\n');
  const admin = await staff(base, ['admin'], { name: 'Ada Admin' });
  const teacher = await staff(base, ['instructor'], { name: 'Tigist Teacher' });
  const course = await db.one(`select id, slug from academy.courses where slug = 'python-programming'`);
  const { cohortId } = await createOpenCohort({ capacity: 10, name: 'Smoke cohort' });
  await db.query(`update academy.cohorts set starts_on = current_date - 7, ends_on = current_date + 50 where id = $1`, [cohortId]);
  await db.query(`insert into academy.cohort_schedule_slots (cohort_id, weekday, start_time, end_time) values ($1, 2, '17:30', '19:30')`, [cohortId]);
  await db.query(`insert into academy.course_instructors (course_id, user_id) values ($1, $2)`, [course.id, teacher.id]);
  await db.query(`insert into academy.cohort_instructors (cohort_id, user_id) values ($1, $2)`, [cohortId, teacher.id]);
  const student = await activeStudent(base, cohortId, course.id, { name: 'Selam Student' });
  const ids = {};
  Object.assign(ids, { course: course.id, slug: course.slug, cohort: cohortId, enrollment: student.enrollmentId });

  const b = teacher.browser;
  await b.get('/en/teach');
  await b.post(`/en/teach/courses/${course.id}/modules`, { title_en: 'Week one', title_am: 'ሳምንት አንድ' });
  ids.module = (await db.one(`select id from academy.course_modules where course_id = $1 and title_en = 'Week one'`, [course.id])).id;
  await b.post(`/en/teach/modules/${ids.module}/status`, { status: 'published' });
  ids.lesson = (await b.post(`/en/teach/modules/${ids.module}/lessons`, { title_en: 'Hello Python', kind: 'text' })).location.split('/').pop();
  await b.post(`/en/teach/lessons/${ids.lesson}`, { module_id: ids.module, kind: 'text', title_en: 'Hello Python', body_en: 'Text **bold**', objectives_en: 'One' });
  await b.post(`/en/teach/lessons/${ids.lesson}/status`, { status: 'published' });
  await b.upload(`/en/teach/resources/lesson/${ids.lesson}`, { title: 'Slides', kind: 'file' }, [{ field: 'file', name: 'slides.pdf', content: PDF }]);
  ids.assignment = (await b.post(`/en/teach/courses/${course.id}/assignments`, { title_en: 'Mini project', submission_type: 'mixed', max_score: '10', max_files: '2', max_file_mb: '2', allowed_extensions: ['pdf', 'py'] })).location.split('/').pop();
  await b.post(`/en/teach/assignments/${ids.assignment}/status`, { status: 'published' });
  ids.exercise = (await b.post(`/en/teach/courses/${course.id}/exercises`, { title_en: 'Quick quiz', mode: 'practice', reveal_answers: 'after_each_attempt' })).location.split('/').pop();
  await b.post(`/en/teach/exercises/${ids.exercise}/questions`, { type: 'single_choice', prompt_en: 'Pick', choices: '* a\nb', points: '1' });
  await b.post(`/en/teach/exercises/${ids.exercise}/questions`, { type: 'code', prompt_en: 'Print hi', points: '1', test_name: ['t'], test_stdin: [''], test_expected: ['hi'], test_mode: ['exact'] });
  await b.post(`/en/teach/exercises/${ids.exercise}/status`, { status: 'published' });
  await b.post(`/en/teach/cohorts/${cohortId}/sessions/generate`, {});
  ids.session = (await db.one(`select id from academy.class_sessions where cohort_id = $1 order by starts_at limit 1`, [cohortId])).id;
  await b.post('/en/teach/announcements', { scope: 'cohort', target: cohortId, title: 'Welcome', body: 'Hi' });

  const s = student.browser;
  await s.upload(`/en/learn/${course.slug}/assignments/${ids.assignment}/submit`, { text_body: 'Done', code_body: 'print(1)' }, [{ field: 'files', name: 'a.py', content: 'print(1)' }]);
  const qs = await db.many(`select id, type from academy.exercise_questions where exercise_id = $1 order by position`, [ids.exercise]);
  await s.post(`/en/learn/${course.slug}/exercises/${ids.exercise}/attempt`, { [`q_${qs[0].id}`]: 'o1', [`q_${qs[1].id}`]: 'print("hi")' });
  ids.submission = (await db.one(`select id from academy.submissions where assignment_id = $1`, [ids.assignment])).id;
  ids.attempt = (await db.one(`select id from academy.exercise_attempts where exercise_id = $1`, [ids.exercise])).id;
  ids.application = (await db.one(`select id from academy.enrollments where id = $1`, [student.enrollmentId])).id;
  return { admin, teacher, student, ids };
}

// seedLearning plus business records: payment methods, a pending payment, an approved payment with receipt, a certificate.
async function seedBusiness(base) {
  const seed = await seedLearning(base);
  const { admin, ids } = seed;
  await admin.browser.post('/en/admin/payment-methods', { kind: 'telebirr', currency: 'ETB', name_en: 'Telebirr', checker: 'telebirr', account_name: 'Eagle Labs',
    account_number: '0911004321', instructions_en: 'Send to 0911004321.\nPaste the transaction number below.', is_active: 'on', requires_reference: 'on' });
  await admin.browser.post('/en/admin/payment-methods', { kind: 'bank_transfer', currency: 'ETB', name_en: 'CBE bank transfer', account_name: 'Eagle Labs Academy',
    account_number: '1000123459876', is_active: 'on', requires_reference: 'on', requires_evidence: 'on', position: '1' });
  const method = await db.one(`select id from academy.payment_methods where name_en = 'Telebirr'`);
  const payer = await registerStudent(base, { name: 'Paying Student' });
  const enr = await db.one(`insert into academy.enrollments (user_id, cohort_id, course_id, status, quoted_amount, quoted_currency, quoted_months)
    values ($1, $2, $3, 'approved', 1000, 'ETB', 1) returning id`, [payer.id, ids.cohort, ids.course]);
  await payer.browser.upload(`/en/applications/${enr.id}/pay`, { method_id: method.id, reference: 'CK12AB34CD' }, []);
  ids.payerEnrollment = enr.id;
  ids.pendingPayment = (await db.one(`select id from academy.payments where enrollment_id = $1`, [enr.id])).id;
  await admin.browser.post(`/en/admin/applications/${ids.enrollment}/record-payment`, { amount: '1000', method: 'k:cash' });
  ids.approvedPayment = (await db.one(`select id from academy.payments where enrollment_id = $1 and status = 'approved'`, [ids.enrollment])).id;
  await db.query(`update academy.certificate_rules set min_lessons_pct = 0 where course_id = $1`, [ids.course]);
  await db.query(`insert into academy.certificate_rules (course_id, min_lessons_pct, min_assignments_pct, min_exercises_pct, min_attendance_pct)
    values ($1, 0, 0, 0, 0) on conflict (course_id) do update set min_lessons_pct = 0, min_assignments_pct = 0, min_exercises_pct = 0, min_attendance_pct = 0`, [ids.course]);
  await admin.browser.post(`/en/admin/certificates/issue/${ids.enrollment}`, {});
  const cert = await db.one(`select id, verification_code from academy.certificates where enrollment_id = $1`, [ids.enrollment]);
  ids.certificate = cert.id; ids.verificationCode = cert.verification_code;
  return { ...seed, payer };
}

module.exports = {
  activeStudent, seedLearning, seedBusiness,
  resetDatabase, startApp, Browser, db, outbox, registerStudent, staff, uniqueEmail, PASSWORD, lastMailTo, linkIn, pathOf, createOpenCohort,
};
