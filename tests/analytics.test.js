'use strict';
// Phase 3: analytics. Exact revenue figures from known records: verified-only revenue, refunds on their own date,
// currencies never mixed, date filters, course filters, CSV exports (formula injection neutralised), admin-only access.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers');

let app, admin, teacher, py, ai, cohortPy, cohortAi;
async function payment({ cohort, course, status, amount, currency = 'ETB', verifiedAt, method = 'bank_transfer', name = 'Student' }) {
  const s = await h.registerStudent(app.base, { name });
  const e = await h.db.one(`insert into academy.enrollments (user_id, cohort_id, course_id, status, quoted_amount, quoted_currency, quoted_months) values ($1, $2, $3, 'active', $4, $5, 1) returning id`,
    [s.id, cohort, course, amount, currency]);
  return (await h.db.one(`insert into academy.payments (enrollment_id, user_id, course_id, cohort_id, amount, currency, method, status, verified_at, submitted_at)
    values ($1, $2, $3, $4, $5, $6, $7, $8, $9, coalesce($9, now())) returning id`, [e.id, s.id, course, cohort, amount, currency, method, status, verifiedAt || null])).id;
}

before(async () => {
  await h.resetDatabase();
  app = await h.startApp();
  admin = await h.staff(app.base, ['admin']);
  teacher = await h.staff(app.base, ['instructor']);
  py = (await h.db.one(`select id from academy.courses where slug = 'python-programming'`)).id;
  ai = (await h.db.one(`select id from academy.courses where slug <> 'python-programming' order by slug limit 1`)).id;
  cohortPy = (await h.createOpenCohort({ capacity: 20, name: 'Py' })).cohortId;
  cohortAi = (await h.db.one(`insert into academy.cohorts (course_id, name, starts_on, capacity, enrollment_status, status) values ($1, 'AI', current_date, 10, 'open', 'planned') returning id`, [ai])).id;
  // Verified in March 2027 (ETB): 1000 + 1500.50 ; verified in April: 1000 ; USD in March: 50.25
  const p1 = await payment({ cohort: cohortPy, course: py, status: 'approved', amount: '1000.00', verifiedAt: '2027-03-05T09:00:00Z', name: '=HYPERLINK("http://evil")' });
  await payment({ cohort: cohortAi, course: ai, status: 'approved', amount: '1500.50', verifiedAt: '2027-03-20T09:00:00Z', method: 'telebirr' });
  await payment({ cohort: cohortPy, course: py, status: 'approved', amount: '1000.00', verifiedAt: '2027-04-02T09:00:00Z' });
  await payment({ cohort: cohortAi, course: ai, status: 'approved', amount: '50.25', currency: 'USD', verifiedAt: '2027-03-10T09:00:00Z', method: 'chapa' });
  // never revenue
  await payment({ cohort: cohortPy, course: py, status: 'pending', amount: '1000.00' });
  await payment({ cohort: cohortPy, course: py, status: 'rejected', amount: '9999.00', verifiedAt: '2027-03-06T09:00:00Z' });
  // refund of 200 recorded in April against the March payment
  await h.db.query(`insert into academy.refunds (payment_id, amount, currency, reason, created_at) values ($1, 200, 'ETB', 'Partial refund', '2027-04-15T09:00:00Z')`, [p1]);
  await h.db.query(`update academy.payments set refunded_amount = 200 where id = $1`, [p1]);
});
after(async () => { await app.close(); await h.db.close(); });

const analytics = require('../src/services/analytics');

test('revenue counts verified payments only, refunds on their own date, per currency', async () => {
  const march = await analytics.revenue({ from: '2027-03-01', to: '2027-03-31' });
  const etb = march.totals.find(t => t.currency.trim() === 'ETB'), usd = march.totals.find(t => t.currency.trim() === 'USD');
  assert.equal(etb.gross, '2500.50');
  assert.equal(etb.refunds, '0');
  assert.equal(etb.net, '2500.50');
  assert.equal(etb.payments, 2);
  assert.equal(usd.gross, '50.25', 'USD is reported on its own, never added to ETB');
  assert.equal(etb.pending, '1000.00', 'waiting payments are shown separately');
  const april = await analytics.revenue({ from: '2027-04-01', to: '2027-04-30' });
  const e2 = april.totals.find(t => t.currency.trim() === 'ETB');
  assert.equal(e2.gross, '1000.00');
  assert.equal(e2.refunds, '200.00');
  assert.equal(e2.net, '800.00');
  const both = await analytics.revenue({ from: '2027-03-01', to: '2027-04-30' });
  const months = both.byMonth.filter(m => m.currency.trim() === 'ETB').map(m => [m.month, m.gross, m.refunds, m.net]);
  assert.deepEqual(months, [['2027-03', '2500.50', '0', '2500.50'], ['2027-04', '1000.00', '200.00', '800.00']]);
  assert.deepEqual(both.months, ['2027-03', '2027-04']);
  const methods = both.byMethod.filter(m => m.currency.trim() === 'ETB').map(m => m.key).sort();
  assert.deepEqual(methods, ['bank_transfer', 'telebirr']);
  // course filter
  const onlyPy = await analytics.revenue({ from: '2027-03-01', to: '2027-04-30', courseId: py });
  assert.equal(onlyPy.totals.find(t => t.currency.trim() === 'ETB').gross, '2000.00');
  assert.equal(onlyPy.totals.find(t => t.currency.trim() === 'USD'), undefined);
});

test('the analytics page renders the figures and is admin-only', async () => {
  const r = await admin.browser.get('/en/admin/analytics?from=2027-03-01&to=2027-04-30');
  assert.equal(r.status, 200);
  assert.match(r.text, /2,500\.5|2500\.5/);
  assert.match(r.text, /USD/);
  assert.match(r.text, /<svg class="chart__svg"/);
  assert.match(r.text, /<title>2027-04: /);
  assert.equal((await teacher.browser.get('/en/admin/analytics')).status, 403);
  assert.equal((await teacher.browser.raw('/en/admin/reports/payments.csv')).status, 403);
  assert.equal((await admin.browser.get('/en/admin/analytics?from=garbage&to=2027-01-01')).status, 200, 'bad dates fall back safely');
  assert.equal((await admin.browser.get('/en/am/admin/analytics')).status, 404);
  assert.equal((await admin.browser.get('/am/admin/analytics?from=2027-03-01&to=2027-04-30')).status, 200);
});

test('CSV exports: period filter, exact values, formula injection neutralised, audited', async () => {
  const r = await admin.browser.raw('/en/admin/reports/payments.csv?from=2027-03-01&to=2027-03-31');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /^text\/csv/);
  assert.match(r.headers.get('content-disposition'), /attachment; filename="eagle-labs-payments-2027-03-01-to-2027-03-31.csv"/);
  const text = r.body.toString('utf8');
  const lines = text.replace(/^﻿/, '').trim().split('\r\n');
  assert.equal(lines.length, 1 + 4, 'header + 4 payments submitted in March (incl. the rejected one)');
  assert.match(text, /"'=HYPERLINK\(""http:\/\/evil""\)"/, 'a cell starting with = is neutralised');
  assert.doesNotMatch(text, /,=HYPERLINK/);
  const rev = (await admin.browser.raw('/en/admin/reports/revenue.csv?from=2027-03-01&to=2027-04-30')).body.toString('utf8');
  assert.match(rev, /ETB,2027-04,1000\.00,200\.00,800\.00/);
  assert.equal((await admin.browser.raw('/en/admin/reports/secrets.csv')).status, 404);
  assert.ok(await h.db.one(`select 1 as x from academy.audit_log where action = 'report.export' and entity_id = 'payments'`));
  for (const k of ['refunds', 'enrollments', 'courses', 'certificates']) assert.equal((await admin.browser.raw(`/en/admin/reports/${k}.csv`)).status, 200, k);
});

test('overview figures come from the records', async () => {
  const o = await analytics.overview();
  assert.equal(o.payments_waiting, 1);
  assert.equal(o.active_students, 6);
  assert.equal(o.instructors, 1);
});

test('audit log: filters and CSV export (admin only); contact email from settings shows on the site', async () => {
  await admin.browser.get('/en/admin/settings?group=academy');
  await admin.browser.post('/en/admin/settings/academy', { academy__name: 'Eagle Labs Academy', contact__email: 'hello@eaglelabs.example' });
  const filtered = await admin.browser.get('/en/admin/audit?action=settings.');
  assert.match(filtered.text, /settings\.update/);
  assert.doesNotMatch(filtered.text, /report\.export/);
  const csv = await admin.browser.raw('/en/admin/audit.csv?action=settings.');
  assert.equal(csv.status, 200);
  assert.match(csv.body.toString('utf8'), /settings\.update/);
  assert.equal((await teacher.browser.raw('/en/admin/audit.csv')).status, 403);
  assert.match((await new h.Browser(app.base).get('/en/contact')).text, /hello@eaglelabs\.example/);
});
