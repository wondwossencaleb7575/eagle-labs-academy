'use strict';
// Phase 3: email. Branded HTML with escaping, delivery log, security emails never stored, welcome email once,
// preferences respected for optional emails only, retries of failed messages, class reminders once, admin email log.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers');
const mailer = require('../src/services/mailer');

let app, admin, teacher, course, cohortId, student;
before(async () => {
  await h.resetDatabase();
  app = await h.startApp();
  admin = await h.staff(app.base, ['admin']);
  teacher = await h.staff(app.base, ['instructor']);
  course = await h.db.one(`select id, slug from academy.courses where slug = 'python-programming'`);
  ({ cohortId } = await h.createOpenCohort({ capacity: 10 }));
  await h.db.query(`insert into academy.cohort_instructors (cohort_id, user_id) values ($1, $2)`, [cohortId, teacher.id]);
});
after(async () => { await app.close(); await h.db.close(); });

test('verification email: branded HTML, logged as security, body never stored', async () => {
  const email = h.uniqueEmail('mailer');
  const b = new h.Browser(app.base);
  await b.get('/en/register');
  await b.post('/en/register', { full_name: '<b>Bold</b> Name', email, password: h.PASSWORD, password_confirm: h.PASSWORD, accept_terms: 'yes' });
  const m = h.lastMailTo(email);
  assert.ok(m.html, 'HTML part');
  assert.ok(m.text, 'text part kept');
  assert.match(m.html, /Eagle Labs Academy/);
  assert.match(m.html, /background:#3d5cff[^>]*>Open<\/a>/, 'the link becomes a button');
  assert.match(m.html, /&lt;b&gt;Bold&lt;\/b&gt;/, 'user text is escaped');
  assert.doesNotMatch(m.html, /<b>Bold<\/b>/);
  const row = await h.db.one(`select * from academy.email_log where to_email = $1`, [email]);
  assert.equal(row.category, 'security');
  assert.equal(row.status, 'sent');
  assert.equal(row.body_text, null, 'security emails keep no body (they carry sign-in links)');
  assert.equal(row.body_html, null);
  // verifying sends one welcome email, never two
  const link = h.linkIn(m);
  await b.get(h.pathOf(link));
  const welcome = h.lastMailTo(email);
  assert.match(welcome.subject, /Welcome/);
  await mailer.send({ to: email, subject: 'Welcome again?', text: 'x', category: 'account', dedupeKey: `welcome:${row.user_id}` });
  assert.equal((await h.db.many(`select 1 from academy.email_log where to_email = $1 and template = 'welcome'`, [email])).length, 1);
  assert.equal(h.lastMailTo(email).subject, welcome.subject, 'the duplicate was not sent');
});

test('preferences turn off optional emails only; in-app notifications always appear', async () => {
  student = await h.activeStudent(app.base, cohortId, course.id, { name: 'Pref Student' });
  await student.browser.get('/en/account');
  await student.browser.post('/en/account/notifications', { email_learning: 'on', email_reminders: 'on' }); // announcements off
  const before = h.outbox.length;
  await teacher.browser.get('/en/teach/announcements');
  await teacher.browser.post('/en/teach/announcements', { scope: 'cohort', target: cohortId, title: 'Quiet announcement', body: 'Hello' });
  assert.ok(await h.db.one(`select 1 as x from academy.notifications where user_id = $1 and title = 'Quiet announcement'`, [student.id]));
  assert.equal(h.outbox.slice(before).filter(m => [].concat(m.to, m.bcc || []).includes(student.email)).length, 0, 'no announcement email');
  // transactional emails ignore preferences
  await h.db.query(`insert into academy.notification_preferences (user_id, email_learning, email_reminders, email_announcements) values ($1, false, false, false)
    on conflict (user_id) do update set email_learning = false, email_reminders = false, email_announcements = false`, [student.id]);
  const notifications = require('../src/services/notifications');
  await notifications.notify([student.id], { kind: 'payment.approved', email: true, build: () => ({ title: 'Payment verified test', body: 'x' }) });
  assert.equal(h.lastMailTo(student.email).subject, 'Payment verified test');
  const page = await student.browser.get('/en/account');
  assert.match(page.text, /Email notifications/);
  assert.doesNotMatch(page.text.match(/name="email_learning"[^>]*>/)[0], /checked/);
});

test('failed emails are retried by the daily job, and their bodies are dropped once sent', async () => {
  const r = await h.db.one(`insert into academy.email_log (category, to_email, subject, body_text, body_html, status, attempts, error)
    values ('payment', 'retry@example.com', 'Retry me', 'Body', '<p>Body</p>', 'failed', 1, 'ETIMEDOUT') returning id`);
  const sec = await h.db.one(`insert into academy.email_log (category, to_email, subject, status, attempts) values ('security', 'sec@example.com', 'Reset', 'failed', 1) returning id`);
  const cron = new h.Browser(app.base);
  const res = await cron.get('/api/cron/cleanup', { headers: { authorization: 'Bearer test-cron-secret' } });
  assert.equal(res.status, 200);
  assert.ok(JSON.parse(res.text).emailRetries >= 1);
  const row = await h.db.one(`select * from academy.email_log where id = $1`, [r.id]);
  assert.equal(row.status, 'sent');
  assert.equal(row.attempts, 2);
  assert.equal(row.body_text, null);
  assert.equal((await h.db.one(`select status from academy.email_log where id = $1`, [sec.id])).status, 'failed', 'security emails are not retried');
  assert.equal(h.lastMailTo('retry@example.com').subject, 'Retry me');
});

test('class reminders: once per student per class', async () => {
  await h.db.query(`insert into academy.class_sessions (cohort_id, starts_at, ends_at, title, meeting_url) values ($1, now() + interval '5 hours', now() + interval '7 hours', 'Loops live', 'https://meet.example.com/abc')`, [cohortId]);
  const cron = new h.Browser(app.base);
  for (let i = 0; i < 2; i++) await cron.get('/api/cron/cleanup', { headers: { authorization: 'Bearer test-cron-secret' } });
  const rows = await h.db.many(`select title, body from academy.notifications where user_id = $1 and kind = 'session.reminder'`, [student.id]);
  assert.equal(rows.length, 1);
  assert.match(rows[0].body, /Loops live/);
});

test('admin email log', async () => {
  const page = await admin.browser.get('/en/admin/emails');
  assert.equal(page.status, 200);
  assert.match(page.text, /Retry me/);
  assert.match((await admin.browser.get('/en/admin/emails?status=failed')).text, /Reset/);
  assert.equal((await teacher.browser.get('/en/admin/emails')).status, 403);
  assert.equal((await student.browser.get('/en/admin/emails')).status, 403);
});
