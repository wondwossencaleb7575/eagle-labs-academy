'use strict';
// Phase 3: Chapa online payments against a local fake Chapa that implements the documented API (initialize, verify).
// Nothing here talks to the real Chapa. Covers: server-side verification as the only source of truth, forged callbacks,
// amount/currency mismatches, idempotency (return page + callback + webhook), webhook signatures, retries, and payments
// that arrive for an application that was withdrawn meanwhile.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const crypto = require('crypto');
const h = require('./helpers');

const SECRET = 'CHASECK_TEST-fakefakefakefakefakefake';
const HOOK = 'webhook-secret-for-tests';
let app, fake, admin, course, cohortId, student;
const chapa = { txs: new Map(), calls: [], down: false, checkoutHost: 'checkout.chapa.co', amountOverride: null };

function startFake() {
  return new Promise(resolve => {
    const srv = http.createServer((req, res) => {
      let body = '';
      req.on('data', c => { body += c; });
      req.on('end', () => {
        chapa.calls.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: body ? JSON.parse(body) : null });
        const send = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
        if (chapa.down) return send(502, { message: 'Bad gateway' });
        if (req.headers.authorization !== `Bearer ${SECRET}`) return send(401, { message: 'Invalid API Key or User doesn’t exist', status: 'failed', data: null });
        if (req.method === 'POST' && req.url === '/v1/transaction/initialize') {
          const b = JSON.parse(body);
          if (chapa.txs.has(b.tx_ref)) return send(400, { message: 'Transaction reference has been used before', status: 'failed', data: null });
          chapa.txs.set(b.tx_ref, { ...b, status: 'pending', reference: `AP${crypto.randomBytes(4).toString('hex')}` });
          return send(200, { message: 'Hosted Link', status: 'success', data: { checkout_url: `https://${chapa.checkoutHost}/checkout/payment/${b.tx_ref}` } });
        }
        const m = req.url.match(/^\/v1\/transaction\/verify\/(.+)$/);
        if (req.method === 'GET' && m) {
          const t = chapa.txs.get(decodeURIComponent(m[1]));
          if (!t) return send(404, { message: 'Invalid transaction or Transaction not found', status: 'failed', data: null });
          if (t.status === 'pending') return send(404, { message: 'Payment not paid yet', status: null, data: null });
          return send(200, { message: 'Payment details', status: 'success', data: {
            first_name: t.first_name, last_name: t.last_name, email: t.email, currency: t.currency, amount: chapa.amountOverride ?? Number(t.amount),
            charge: 3.5, mode: 'test', method: 'test', type: 'API', status: t.status, reference: t.reference, tx_ref: t.tx_ref } });
        }
        send(404, { message: 'not found' });
      });
    });
    srv.listen(0, '127.0.0.1', () => resolve(srv));
  });
}
const sign = raw => crypto.createHmac('sha256', HOOK).update(raw).digest('hex');
async function webhook(payload, { signature = true } = {}) {
  const raw = JSON.stringify(payload);
  const res = await fetch(`${app.base}/api/webhooks/chapa`, { method: 'POST', body: raw, headers: { 'content-type': 'application/json', ...(signature ? { 'x-chapa-signature': sign(raw) } : { 'x-chapa-signature': 'bad' }) } });
  return res.status;
}
async function enroll(s, amount = '1000.00') {
  return (await h.db.one(`insert into academy.enrollments (user_id, cohort_id, course_id, status, quoted_amount, quoted_currency, quoted_months)
    values ($1, $2, $3, 'approved', $4, 'ETB', 1) returning id`, [s.id, cohortId, course.id, amount])).id;
}
const txOf = e => h.db.one(`select * from academy.provider_transactions where enrollment_id = $1 order by created_at desc limit 1`, [e]);

before(async () => {
  fake = await startFake();
  Object.assign(process.env, { CHAPA_SECRET_KEY: SECRET, CHAPA_WEBHOOK_SECRET: HOOK, CHAPA_API_BASE: `http://127.0.0.1:${fake.address().port}/v1` });
  await h.resetDatabase();
  app = await h.startApp();
  admin = await h.staff(app.base, ['admin']);
  course = await h.db.one(`select id, slug from academy.courses where slug = 'python-programming'`);
  ({ cohortId } = await h.createOpenCohort({ capacity: 10 }));
  await h.db.query(`update academy.cohorts set starts_on = current_date, ends_on = current_date + 60 where id = $1`, [cohortId]);
  student = await h.registerStudent(app.base, { name: 'Online Payer' });
});
after(async () => {
  for (const k of ['CHAPA_SECRET_KEY', 'CHAPA_WEBHOOK_SECRET', 'CHAPA_API_BASE']) delete process.env[k];
  await app.close(); await h.db.close(); fake.close();
});

let e1, tx1;
test('online payment is offered only when configured and switched on by an admin', async () => {
  e1 = await enroll(student);
  assert.doesNotMatch((await student.browser.get(`/en/applications/${e1}`)).text, /Pay online with Chapa/);
  await student.browser.post(`/en/applications/${e1}/checkout`, {});
  assert.equal(await txOf(e1), null);
  await admin.browser.get('/en/admin/settings?group=payments');
  await admin.browser.post('/en/admin/settings/payments', { payments__currencies: 'ETB', payments__receipt_max_age_days: '45', payments__reminder_days: '5', payments__chapa_enabled: 'on' });
  assert.match((await admin.browser.get('/en/admin/settings?group=payments')).text, /Test keys/);
  assert.match((await student.browser.get(`/en/applications/${e1}`)).text, /Pay online with Chapa/);
});

test('checkout: our reference, the quoted amount, the secret key only on the server', async () => {
  const r = await student.browser.post(`/en/applications/${e1}/checkout`, { amount: '1' });
  assert.equal(r.status, 303);
  assert.match(r.location, /^https:\/\/checkout\.chapa\.co\/checkout\/payment\/EL-/);
  tx1 = await txOf(e1);
  assert.equal(tx1.status, 'initialized');
  assert.equal(tx1.amount, '1000.00');
  const init = chapa.calls.find(c => c.url === '/v1/transaction/initialize');
  assert.equal(init.auth, `Bearer ${SECRET}`);
  assert.equal(init.body.amount, '1000.00');
  assert.equal(init.body.currency, 'ETB');
  assert.equal(init.body.tx_ref, tx1.tx_ref);
  assert.equal(init.body.callback_url, 'http://academy.test/api/webhooks/chapa/callback');
  assert.match(init.body.return_url, /^http:\/\/academy\.test\/en\/payments\/return\?tx_ref=EL-/);
  assert.doesNotMatch(r.text + (await student.browser.get(`/en/applications/${e1}`)).text, /CHASECK/, 'the key never reaches a browser');
  // clicking again within minutes reuses the same checkout instead of creating another transaction
  await student.browser.post(`/en/applications/${e1}/checkout`, {});
  assert.equal((await h.db.one(`select count(*)::int as n from academy.provider_transactions where enrollment_id = $1`, [e1])).n, 1);
});

test('a redirect or a forged "success" callback grants nothing: only Chapa verification counts', async () => {
  const back = await student.browser.get(`/en/payments/return?tx_ref=${tx1.tx_ref}&status=success`);
  assert.equal(back.status, 200);
  assert.match(back.text, /Waiting for confirmation/);
  const cb = await fetch(`${app.base}/api/webhooks/chapa/callback?trx_ref=${tx1.tx_ref}&status=success&ref_id=FAKE`);
  assert.equal(cb.status, 200);
  assert.equal(await h.db.one(`select 1 as x from academy.payments where enrollment_id = $1`, [e1]), null);
  assert.equal((await h.db.one(`select status from academy.enrollments where id = $1`, [e1])).status, 'approved');
  // someone else's return link
  const other = await h.registerStudent(app.base);
  assert.equal((await other.browser.get(`/en/payments/return?tx_ref=${tx1.tx_ref}`)).status, 404);
});

test('amount mismatch reported by Chapa is never accepted', async () => {
  chapa.txs.get(tx1.tx_ref).status = 'success';
  chapa.amountOverride = 10;
  const back = await student.browser.get(`/en/payments/return?tx_ref=${tx1.tx_ref}`);
  assert.match(back.text, /needs a check/);
  assert.equal(await h.db.one(`select 1 as x from academy.payments where enrollment_id = $1`, [e1]), null);
  assert.match((await txOf(e1)).last_error, /amount 10 != 1000.00/);
  chapa.amountOverride = null;
});

test('verified payment: approved once, receipt issued, enrollment active, whatever arrives first', async () => {
  const results = await Promise.all([
    student.browser.get(`/en/payments/return?tx_ref=${tx1.tx_ref}`),
    fetch(`${app.base}/api/webhooks/chapa/callback?trx_ref=${tx1.tx_ref}`),
    webhook({ event: 'charge.success', tx_ref: tx1.tx_ref, status: 'success', reference: 'X', amount: '1000.00', currency: 'ETB' }),
  ]);
  assert.match(results[0].text, /Payment confirmed|Waiting/);
  const pays = await h.db.many(`select * from academy.payments where enrollment_id = $1`, [e1]);
  assert.equal(pays.length, 1);
  assert.equal(pays[0].status, 'approved');
  assert.equal(pays[0].method, 'chapa');
  assert.equal(pays[0].amount, '1000.00');
  assert.equal(pays[0].verified_by, null, 'verified by the provider, not a person');
  assert.ok(await h.db.one(`select 1 as x from academy.receipts where payment_id = $1`, [pays[0].id]));
  assert.equal((await h.db.one(`select status from academy.enrollments where id = $1`, [e1])).status, 'active');
  assert.equal((await txOf(e1)).status, 'succeeded');
  assert.ok(await h.db.one(`select 1 as x from academy.notifications where user_id = $1 and kind = 'payment.approved'`, [student.id]));
  const ev = await h.db.one(`select note from academy.payment_events where payment_id = $1`, [pays[0].id]);
  assert.match(ev.note, /Verified with Chapa/);
  // a duplicate webhook delivery is acknowledged without doing anything
  assert.equal(await webhook({ event: 'charge.success', tx_ref: tx1.tx_ref, status: 'success', reference: 'X', amount: '1000.00', currency: 'ETB' }), 200);
  assert.equal((await h.db.many(`select 1 from academy.payments where enrollment_id = $1`, [e1])).length, 1);
});

test('webhooks: bad signatures are refused and recorded; unknown events are ignored', async () => {
  const s = await h.registerStudent(app.base);
  const e = await enroll(s);
  await s.browser.post(`/en/applications/${e}/checkout`, {});
  const tx = await txOf(e);
  chapa.txs.get(tx.tx_ref).status = 'success';
  assert.equal(await webhook({ event: 'charge.success', tx_ref: tx.tx_ref, status: 'success' }, { signature: false }), 401);
  assert.equal(await h.db.one(`select 1 as x from academy.payments where enrollment_id = $1`, [e]), null);
  assert.ok(await h.db.one(`select 1 as x from academy.webhook_events where signature_ok = false`));
  // the documented chapa-signature header (HMAC of the secret) is also accepted
  const raw = JSON.stringify({ event: 'charge.success', tx_ref: tx.tx_ref, status: 'success', reference: 'R2' });
  const res = await fetch(`${app.base}/api/webhooks/chapa`, { method: 'POST', body: raw, headers: { 'content-type': 'application/json', 'chapa-signature': sign(HOOK) } });
  assert.equal(res.status, 200);
  assert.equal((await h.db.one(`select status from academy.payments where enrollment_id = $1`, [e])).status, 'approved');
  assert.equal(await webhook({ event: 'payout.success', reference: 'P1', status: 'success' }), 200);
  assert.equal(await webhook({ event: 'charge.success', tx_ref: 'EL-UNKNOWN-REF', status: 'success' }), 200);
  assert.equal(await webhook('not json at all'), 200);
});

test('Chapa down: webhook asks for a retry, and the retry is processed', async () => {
  const s = await h.registerStudent(app.base);
  const e = await enroll(s);
  await s.browser.post(`/en/applications/${e}/checkout`, {});
  const tx = await txOf(e);
  chapa.txs.get(tx.tx_ref).status = 'success';
  chapa.down = true;
  const payload = { event: 'charge.success', tx_ref: tx.tx_ref, status: 'success', reference: 'R3' };
  assert.equal(await webhook(payload), 503);
  assert.equal(await h.db.one(`select 1 as x from academy.payments where enrollment_id = $1`, [e]), null);
  chapa.down = false;
  assert.equal(await webhook(payload), 200);
  assert.equal((await h.db.one(`select status from academy.payments where enrollment_id = $1`, [e])).status, 'approved');
});

test('failed payments and withdrawn applications', async () => {
  const s = await h.registerStudent(app.base);
  const e = await enroll(s);
  await s.browser.post(`/en/applications/${e}/checkout`, {});
  let tx = await txOf(e);
  chapa.txs.get(tx.tx_ref).status = 'failed';
  assert.match((await s.browser.get(`/en/payments/return?tx_ref=${tx.tx_ref}`)).text, /Payment not completed/);
  assert.equal((await txOf(e)).status, 'failed');
  // pays, but withdrew the application before Chapa confirmed: money recorded, no access, admin must act
  await h.db.query(`update academy.provider_transactions set created_at = now() - interval '1 hour' where enrollment_id = $1`, [e]);
  await s.browser.post(`/en/applications/${e}/checkout`, {});
  tx = await txOf(e);
  await s.browser.post(`/en/applications/${e}/withdraw`, {});
  chapa.txs.get(tx.tx_ref).status = 'success';
  await s.browser.get(`/en/payments/return?tx_ref=${tx.tx_ref}`);
  const p = await h.db.one(`select * from academy.payments where enrollment_id = $1`, [e]);
  assert.equal(p.status, 'pending');
  assert.match(p.admin_note, /no longer approved/);
  assert.equal((await h.db.one(`select status from academy.enrollments where id = $1`, [e])).status, 'withdrawn');
  assert.equal(await h.db.one(`select 1 as x from academy.receipts where payment_id = $1`, [p.id]), null);
});

test('a checkout link to any host other than chapa.co is refused', async () => {
  chapa.checkoutHost = 'evil.example';
  const s = await h.registerStudent(app.base);
  const e = await enroll(s);
  const r = await s.browser.post(`/en/applications/${e}/checkout`, {});
  assert.equal(r.status, 303);
  assert.doesNotMatch(r.location, /evil/);
  assert.equal((await txOf(e)).status, 'failed');
  chapa.checkoutHost = 'checkout.chapa.co';
});
