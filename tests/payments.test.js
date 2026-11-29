'use strict';
// Phase 3: payments. Methods configured by admins, student payment reports, automatic receipt checks through the relay,
// approval (enrollment activation + gapless receipts), rejection, refunds, manual records, settings, and the database
// guarantees behind them (immutable amounts, guarded transitions, append-only history, no double use of a reference).
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const h = require('./helpers');

let app, admin, teacher, course, cohortId, s1, s2, s3, telebirr, bank;
const RELAY = 'relay-token-for-tests-0123456789abcdef';
const FIX = fs.readFileSync(path.join(__dirname, 'fixtures', 'receipts', 'telebirr-receipt.synthetic.html'), 'utf8');
const eatNow = () => { const d = new Date(Date.now() + 3 * 3600e3); const p = n => String(n).padStart(2, '0'); return `${p(d.getUTCDate())}-${p(d.getUTCMonth() + 1)}-${d.getUTCFullYear()} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:00`; };
const receiptFor = (id, amount = '1,000.00') => FIX.replace(/CK12AB34CD/g, id).replace('28-11-2026 14:32:10', eatNow()).replace(/1,000\.00 Birr/g, `${amount} Birr`);

async function approvedEnrollment(student, { amount = '1000.00', months = 1 } = {}) {
  return (await h.db.one(`insert into academy.enrollments (user_id, cohort_id, course_id, status, quoted_amount, quoted_currency, quoted_months)
    values ($1, $2, $3, 'approved', $4, 'ETB', $5) returning id`, [student.id, cohortId, course.id, amount, months])).id;
}
const payment = id => h.db.one(`select * from academy.payments where id = $1`, [id]);
const latestPayment = enrollmentId => h.db.one(`select * from academy.payments where enrollment_id = $1 order by submitted_at desc limit 1`, [enrollmentId]);

before(async () => {
  process.env.RECEIPT_RELAY_TOKEN = RELAY;
  delete process.env.RECEIPT_CHECK_MODE;
  await h.resetDatabase();
  app = await h.startApp();
  admin = await h.staff(app.base, ['admin'], { name: 'Ada Admin' });
  teacher = await h.staff(app.base, ['instructor'], { name: 'Tigist Teacher' });
  course = await h.db.one(`select id, slug from academy.courses where slug = 'python-programming'`);
  ({ cohortId } = await h.createOpenCohort({ capacity: 10, name: 'Paying cohort' }));
  await h.db.query(`update academy.cohorts set starts_on = current_date, ends_on = current_date + 55 where id = $1`, [cohortId]);
  s1 = await h.registerStudent(app.base, { name: 'Selam Student' });
  s2 = await h.registerStudent(app.base, { name: 'Abebe Student' });
  s3 = await h.registerStudent(app.base, { name: 'Hana Student' });
});
after(async () => { delete process.env.RECEIPT_RELAY_TOKEN; await app.close(); await h.db.close(); });

test('admins configure payment methods; nothing is shown until they do', async () => {
  const e = await approvedEnrollment(s1);
  let page = await s1.browser.get(`/en/applications/${e}`);
  assert.match(page.text, /Payment instructions will appear here soon/);
  const b = admin.browser;
  await b.get('/en/admin/payment-methods');
  let r = await b.post('/en/admin/payment-methods', { kind: 'telebirr', currency: 'ETB', name_en: 'Telebirr', checker: 'telebirr', is_active: 'on' });
  assert.equal(r.status, 422, 'a checked method needs the account receipts must show');
  r = await b.post('/en/admin/payment-methods', { kind: 'telebirr', currency: 'ETB', name_en: 'Telebirr', checker: 'telebirr', account_name: 'Tigist Alemu', account_number: '0911004321',
    instructions_en: 'Send to 0911004321\nThen paste the transaction number.', is_active: 'on', requires_reference: 'on' });
  assert.equal(r.status, 303);
  await b.post('/en/admin/payment-methods', { kind: 'bank_transfer', currency: 'ETB', name_en: 'CBE transfer', account_name: 'Eagle Labs', account_number: '1000123459876', requires_evidence: 'on', requires_reference: 'on' });
  telebirr = await h.db.one(`select * from academy.payment_methods where name_en = 'Telebirr'`);
  bank = await h.db.one(`select * from academy.payment_methods where name_en = 'CBE transfer'`);
  assert.ok(await h.db.one(`select 1 as x from academy.audit_log where action = 'payment_method.create'`));
  page = await s1.browser.get(`/en/applications/${e}`);
  assert.match(page.text, /Telebirr/);
  assert.match(page.text, /0911004321/);
  assert.doesNotMatch(page.text, /CBE transfer/, 'inactive methods are hidden');
  assert.match(page.text, /1,000 ETB|1000 ETB/);
  assert.equal((await s1.browser.get('/en/admin/payment-methods')).status, 403);
  assert.equal((await teacher.browser.post('/en/admin/payment-methods', { kind: 'cash', currency: 'ETB', name_en: 'x' })).status, 403);
  await b.post(`/en/admin/payment-methods/${bank.id}`, { ...bank, kind: 'bank_transfer', currency: 'ETB', requires_evidence: 'on', requires_reference: 'on', is_active: 'on', position: '1' });
});

let e1, p1;
test('students report a payment: amount comes from the quote, references are validated, one open payment at a time', async () => {
  e1 = (await h.db.one(`select id from academy.enrollments where user_id = $1`, [s1.id])).id;
  const pay = (s, enr, fields, files = []) => s.browser.upload(`/en/applications/${enr}/pay`, fields, files);
  await pay(s1, e1, { method_id: telebirr.id, reference: '' });
  assert.equal(await latestPayment(e1), null, 'reference required');
  await pay(s1, e1, { method_id: telebirr.id, reference: 'not a telebirr id!' });
  assert.equal(await latestPayment(e1), null);
  await pay(s1, e1, { method_id: bank.id, reference: 'FT26333ABC12' });
  assert.equal(await latestPayment(e1), null, 'bank method requires a receipt file');
  const r = await pay(s1, e1, { method_id: telebirr.id, reference: 'https://transactioninfo.ethiotelecom.et/receipt/ck12ab34cd', amount: '1', currency: 'USD' });
  assert.equal(r.status, 303);
  p1 = await latestPayment(e1);
  assert.equal(p1.status, 'pending');
  assert.equal(p1.amount, '1000.00', 'the browser cannot choose the amount');
  assert.equal(p1.currency, 'ETB');
  assert.equal(p1.provider_reference, 'CK12AB34CD', 'link reduced to the transaction id');
  assert.equal(p1.months_covered, 1);
  assert.ok(p1.period_start && p1.period_end);
  const ev = await h.db.many(`select * from academy.payment_events where payment_id = $1`, [p1.id]);
  assert.deepEqual(ev.map(x => [x.from_status, x.to_status, x.actor_id]), [[null, 'pending', s1.id]]);
  assert.ok(await h.db.one(`select 1 as x from academy.notifications where user_id = $1 and kind = 'payment.submitted'`, [admin.id]));
  assert.ok(await h.db.one(`select 1 as x from academy.receipt_checks where payment_id = $1 and status = 'queued'`, [p1.id]));

  await pay(s1, e1, { method_id: telebirr.id, reference: 'CK99ZZ99ZZ' });
  assert.equal((await h.db.one(`select count(*)::int as n from academy.payments where enrollment_id = $1`, [e1])).n, 1, 'one open payment');
  const e2 = await approvedEnrollment(s2);
  await pay(s2, e2, { method_id: telebirr.id, reference: 'CK12AB34CD' });
  assert.equal(await latestPayment(e2), null, 'a reference already used by someone else is refused');
  // other people's payments and applications are invisible
  assert.equal((await s2.browser.get(`/en/payments/${p1.id}`)).status, 404);
  assert.equal((await s2.browser.raw(`/en/payments/${p1.id}/receipt.pdf`)).status, 404);
  assert.equal((await s2.browser.upload(`/en/applications/${e1}/pay`, { method_id: telebirr.id, reference: 'CK55AA55AA' }, [])).status, 404);
  assert.equal((await s1.browser.raw(`/en/payments/${p1.id}/receipt.pdf`)).status, 404, 'no receipt before verification');
  assert.match((await s1.browser.get('/en/payments')).text, /CK12AB34CD/);
});

test('receipt relay: token required, official URLs only, results stored on the payment', async () => {
  const anon = await fetch(`${app.base}/api/relay/receipt-checks`);
  assert.equal(anon.status, 401);
  const bad = await fetch(`${app.base}/api/relay/receipt-checks`, { headers: { authorization: 'Bearer nope' } });
  assert.equal(bad.status, 401);
  const auth = { authorization: `Bearer ${RELAY}` };
  const claim = await (await fetch(`${app.base}/api/relay/receipt-checks`, { headers: auth })).json();
  assert.equal(claim.checks.length, 1);
  const c = claim.checks[0];
  assert.equal(c.url, 'https://transactioninfo.ethiotelecom.et/receipt/CK12AB34CD');
  assert.equal((await (await fetch(`${app.base}/api/relay/receipt-checks`, { headers: auth })).json()).checks.length, 0, 'claimed checks are not handed out twice');
  const post = await fetch(`${app.base}/api/relay/receipt-checks/${c.id}`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ status: 200, body: receiptFor('CK12AB34CD') }) });
  assert.equal((await post.json()).outcome, 'verified');
  const p = await payment(p1.id);
  assert.equal(p.check_outcome, 'verified');
  assert.equal(p.provider_transaction_id, 'CK12AB34CD');
  assert.equal(p.status, 'pending', 'a matching receipt never approves by itself');
  // posting again for a finished check is refused
  assert.equal((await fetch(`${app.base}/api/relay/receipt-checks/${c.id}`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: '{"body":"x"}' })).status, 404);
  // a relay POST carries no cookies and needs no CSRF token, but cannot reach anything else
  assert.equal((await fetch(`${app.base}/api/relay/whatever`, { headers: auth })).status, 404);
  const page = await admin.browser.get(`/en/admin/payments/${p1.id}`);
  assert.match(page.text, /Receipt matches/);
  assert.match(page.text, /Abebe Kebede Tadesse/);
});

test('approval activates the enrollment once, issues a gapless receipt, and notifies the student', async () => {
  assert.equal((await teacher.browser.post(`/en/admin/payments/${p1.id}/approve`, {})).status, 403);
  assert.equal((await s1.browser.post(`/en/admin/payments/${p1.id}/approve`, {})).status, 403);
  const b = admin.browser;
  await b.get(`/en/admin/payments/${p1.id}`);
  const results = await Promise.all([1, 2, 3].map(() => b.post(`/en/admin/payments/${p1.id}/approve`, { note: 'Seen in the Telebirr account' })));
  assert.ok(results.every(r => r.status === 303));
  const p = await payment(p1.id);
  assert.equal(p.status, 'approved');
  assert.equal(p.verified_by, admin.id);
  const receipts = await h.db.many(`select number from academy.receipts where payment_id = $1`, [p1.id]);
  assert.equal(receipts.length, 1);
  assert.match(receipts[0].number, /^EL-\d{4}-000001$/);
  assert.equal((await h.db.one(`select status from academy.enrollments where id = $1`, [e1])).status, 'active');
  assert.equal((await h.db.many(`select 1 from academy.enrollment_events where enrollment_id = $1 and to_status = 'active'`, [e1])).length, 1);
  const ev = await h.db.many(`select from_status, to_status, actor_id, note from academy.payment_events where payment_id = $1 order by id`, [p1.id]);
  assert.deepEqual(ev.map(x => `${x.from_status}->${x.to_status}`), ['null->pending', 'pending->approved']);
  assert.equal(ev[1].actor_id, admin.id);
  assert.equal(ev[1].note, 'Seen in the Telebirr account');
  assert.ok(await h.db.one(`select 1 as x from academy.audit_log where action = 'payment.approve' and entity_id = $1`, [p1.id]));
  assert.ok(await h.db.one(`select 1 as x from academy.notifications where user_id = $1 and kind = 'payment.approved'`, [s1.id]));
  assert.ok(await h.db.one(`select 1 as x from academy.notifications where user_id = $1 and kind = 'enrollment.active'`, [s1.id]));
  assert.equal((await s1.browser.get(`/en/learn/${course.slug}`)).status, 200, 'course access granted');
  const pdf = await s1.browser.raw(`/en/payments/${p1.id}/receipt.pdf`);
  assert.equal(pdf.status, 200);
  assert.equal(pdf.headers.get('content-type'), 'application/pdf');
  assert.equal(pdf.body.subarray(0, 5).toString(), '%PDF-');
  assert.equal((await b.raw(`/en/admin/payments/${p1.id}/receipt.pdf`)).status, 200);
});

test('monthly plan: next month continues the billing period; numbers stay gapless; paid in full stops payments', async () => {
  await s1.browser.upload(`/en/applications/${e1}/pay`, { method_id: telebirr.id, reference: 'CK22BB22BB' }, []);
  const p2 = await latestPayment(e1);
  const first = await payment(p1.id);
  const nextDay = new Date(new Date(first.period_end).getTime() + 86400e3).toISOString().slice(0, 10);
  assert.equal(new Date(p2.period_start).toISOString().slice(0, 10), nextDay);
  await admin.browser.post(`/en/admin/payments/${p2.id}/approve`, {});
  assert.match((await h.db.one(`select number from academy.receipts where payment_id = $1`, [p2.id])).number, /-000002$/);
  // the cohort lasts 56 days: two monthly payments cover it
  const page = await s1.browser.get(`/en/applications/${e1}`);
  assert.match(page.text, /paid in full/);
  await s1.browser.upload(`/en/applications/${e1}/pay`, { method_id: telebirr.id, reference: 'CK33CC33CC' }, []);
  assert.equal((await latestPayment(e1)).id, p2.id, 'nothing more to pay');
});

test('rejection needs a reason, frees the reference, and the student sees why', async () => {
  const e3 = await approvedEnrollment(s3);
  await s3.browser.upload(`/en/applications/${e3}/pay`, { method_id: bank.id, reference: 'FT26333ABC99' },
    [{ field: 'evidence', name: 'receipt.pdf', content: Buffer.from('%PDF-1.4\n%%EOF\n'), type: 'application/pdf' }]);
  const p = await latestPayment(e3);
  assert.equal(p.evidence_mime, 'application/pdf');
  assert.equal((await admin.browser.raw(`/en/admin/payments/${p.id}/evidence`)).status, 200);
  assert.equal((await s3.browser.raw(`/en/payments/${p.id}/evidence`)).status, 200);
  assert.equal((await s2.browser.raw(`/en/payments/${p.id}/evidence`)).status, 404);
  await admin.browser.post(`/en/admin/payments/${p.id}/reject`, { reason: '' });
  assert.equal((await payment(p.id)).status, 'pending');
  await admin.browser.post(`/en/admin/payments/${p.id}/reject`, { reason: 'No transfer with this reference reached our account.' });
  assert.equal((await payment(p.id)).status, 'rejected');
  assert.match((await s3.browser.get(`/en/payments/${p.id}`)).text, /No transfer with this reference/);
  await admin.browser.post(`/en/admin/payments/${p.id}/approve`, {});
  assert.equal((await payment(p.id)).status, 'rejected', 'a rejected payment can never be approved');
  // a fake evidence file is refused
  await s3.browser.upload(`/en/applications/${e3}/pay`, { method_id: bank.id, reference: 'FT26333ABC98' }, [{ field: 'evidence', name: 'receipt.pdf', content: '<html>not a pdf</html>' }]);
  assert.equal((await latestPayment(e3)).id, p.id);
  // the rejected reference may be used again (e.g. it was the right one, mistyped account)
  await s3.browser.upload(`/en/applications/${e3}/pay`, { method_id: bank.id, reference: 'FT26333ABC99' }, [{ field: 'evidence', name: 'r.png', content: Buffer.from('\x89PNG\r\n\x1a\n0000', 'latin1'), type: 'image/png' }]);
  const again = await latestPayment(e3);
  assert.notEqual(again.id, p.id);
  // student cancels their own pending report
  await s3.browser.post(`/en/payments/${again.id}/cancel`, {});
  assert.equal((await payment(again.id)).status, 'cancelled');
});

test('refunds: partial, never more than paid, full refund marks the payment, optional enrollment cancellation', async () => {
  const b = admin.browser;
  await b.post(`/en/admin/payments/${p1.id}/refund`, { amount: '200', reason: 'Missed first week' });
  let p = await payment(p1.id);
  assert.equal(p.refunded_amount, '200.00');
  assert.equal(p.status, 'approved');
  await b.post(`/en/admin/payments/${p1.id}/refund`, { amount: '800.01', reason: 'Too much' });
  assert.equal((await payment(p1.id)).refunded_amount, '200.00', 'more than what is left is refused');
  await b.post(`/en/admin/payments/${p1.id}/refund`, { amount: '800.00', reason: 'Leaving the course', cancel_enrollment: 'on' });
  p = await payment(p1.id);
  assert.equal(p.status, 'refunded');
  assert.equal(p.refunded_amount, '1000.00');
  assert.equal((await h.db.one(`select status from academy.enrollments where id = $1`, [e1])).status, 'cancelled');
  assert.equal((await s1.browser.get(`/en/learn/${course.slug}`)).status, 403, 'access removed');
  const rf = await h.db.many(`select amount from academy.refunds where payment_id = $1 order by created_at`, [p1.id]);
  assert.deepEqual(rf.map(r => r.amount), ['200.00', '800.00']);
  assert.ok(await h.db.one(`select 1 as x from academy.notifications where user_id = $1 and kind = 'payment.refunded'`, [s1.id]));
  // the receipt still exists (money was received) and shows the refund
  assert.equal((await s1.browser.raw(`/en/payments/${p1.id}/receipt.pdf`)).status, 200);
});

test('the database itself protects financial records', async () => {
  // h.db connects as the application role, like the running site
  await assert.rejects(h.db.query(`update academy.payments set amount = 1 where id = $1`, [p1.id]), /permission denied/);
  await assert.rejects(h.db.query(`update academy.payments set user_id = $2 where id = $1`, [p1.id, s2.id]), /permission denied/);
  await assert.rejects(h.db.query(`delete from academy.payments where id = $1`, [p1.id]), /permission denied/);
  await assert.rejects(h.db.query(`update academy.payment_events set note = 'x'`), /permission denied/);
  await assert.rejects(h.db.query(`delete from academy.refunds`), /permission denied/);
  await assert.rejects(h.db.query(`update academy.receipts set number = 'x'`), /permission denied/);
  await assert.rejects(h.db.query(`update academy.payments set status = 'approved' where id = $1`, [p1.id]), /cannot go from refunded to approved/);
  const rejected = await h.db.one(`select id from academy.payments where status = 'rejected' limit 1`);
  await assert.rejects(h.db.query(`update academy.payments set status = 'approved' where id = $1`, [rejected.id]), /cannot go from rejected to approved/);
  await assert.rejects(h.db.query(`update academy.payments set refunded_amount = amount + 1 where id = $1`, [p1.id]), /payments_refund_le_amount/);
});

test('admins record cash payments (with receipt) or activate without payment only with a reason', async () => {
  const s4 = await h.registerStudent(app.base, { name: 'Cash Student' });
  const e4 = await approvedEnrollment(s4, { amount: '1500.00', months: 2 });
  const b = admin.browser;
  await b.get(`/en/admin/applications/${e4}`);
  await b.post(`/en/admin/applications/${e4}/action`, { action: 'activate', message: '' });
  assert.equal((await h.db.one(`select status from academy.enrollments where id = $1`, [e4])).status, 'approved', 'override needs a reason');
  const r = await b.post(`/en/admin/applications/${e4}/record-payment`, { amount: '1500', method: 'k:cash', reference: 'Cash box 12', note: 'Paid at the office' });
  assert.equal(r.status, 303);
  const p = await latestPayment(e4);
  assert.equal(p.status, 'approved');
  assert.equal(p.method, 'cash');
  assert.equal(p.months_covered, 2);
  assert.equal((await h.db.one(`select status from academy.enrollments where id = $1`, [e4])).status, 'active');
  assert.ok(await h.db.one(`select 1 as x from academy.receipts where payment_id = $1`, [p.id]));
  const s5 = await h.registerStudent(app.base, { name: 'Scholar Student' });
  const e5 = await approvedEnrollment(s5);
  await b.post(`/en/admin/applications/${e5}/action`, { action: 'activate', message: 'Full scholarship (board decision 4/2026)' });
  assert.equal((await h.db.one(`select status from academy.enrollments where id = $1`, [e5])).status, 'active');
  assert.ok(await h.db.one(`select 1 as x from academy.audit_log where action = 'enrollment.activate_override' and entity_id = $1`, [e5]));
  assert.equal(await h.db.one(`select 1 as x from academy.payments where enrollment_id = $1`, [e5]), null, 'no fake payment is created');
  // a pending payment of a withdrawn application cannot be approved
  const s6 = await h.registerStudent(app.base, { name: 'Leaving Student' });
  const e6 = await approvedEnrollment(s6);
  await s6.browser.upload(`/en/applications/${e6}/pay`, { method_id: telebirr.id, reference: 'CK66DD66DD' }, []);
  await s6.browser.post(`/en/applications/${e6}/withdraw`, {});
  const p6 = await latestPayment(e6);
  await b.post(`/en/admin/payments/${p6.id}/approve`, {});
  assert.equal((await payment(p6.id)).status, 'pending');
});

test('admin payment list filters and search', async () => {
  const b = admin.browser;
  assert.match((await b.get('/en/admin/payments?status=refunded')).text, /Selam Student/);
  assert.doesNotMatch((await b.get('/en/admin/payments?status=refunded')).text, /Cash Student/);
  assert.match((await b.get('/en/admin/payments?q=CK66DD66DD')).text, /Leaving Student/);
  assert.match((await b.get('/en/admin/payments?q=EL-')).text, /Cash Student/);
  assert.match((await b.get('/en/admin/payments?method=cash')).text, /Cash Student/);
  assert.equal((await s1.browser.get('/en/admin/payments')).status, 403);
});

test('settings are validated, audited and admin-only', async () => {
  const b = admin.browser;
  await b.get('/en/admin/settings?group=academy');
  let r = await b.post('/en/admin/settings/academy', { academy__name: 'Eagle Labs Academy', contact__email: 'not-an-email', site__timezone: 'Africa/Addis_Ababa' });
  assert.equal(r.status, 422);
  r = await b.post('/en/admin/settings/academy', { academy__name: 'Eagle Labs Academy', academy__legal_name: 'Eagle Labs PLC', contact__email: 'hello@eaglelabs.example', site__timezone: 'Africa/Addis_Ababa' });
  assert.equal(r.status, 303);
  const row = await h.db.one(`select value from academy.settings where key = 'academy.legal_name'`);
  assert.equal(row.value, 'Eagle Labs PLC');
  const a = await h.db.one(`select detail from academy.audit_log where action = 'settings.update' order by id desc limit 1`);
  assert.equal(a.detail['academy.legal_name'].to, 'Eagle Labs PLC');
  r = await b.post('/en/admin/settings/payments', { payments__currencies: ['ETB', 'BTC'], payments__receipt_max_age_days: '400' });
  assert.equal(r.status, 422);
  assert.equal((await s1.browser.post('/en/admin/settings/academy', { academy__name: 'Hacked' })).status, 403);
  assert.equal((await teacher.browser.get('/en/admin/settings')).status, 403);
});
