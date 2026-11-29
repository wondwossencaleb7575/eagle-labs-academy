'use strict';
// Online payment providers. Today: Chapa (implemented from its documentation). Telebirr's merchant API is not
// connected: its documentation is only given to onboarded merchants, so nothing here pretends otherwise.
//
// Flow (Chapa):
//   start(user, enrollment)  -> provider_transactions row (our tx_ref, amount from the quote) -> Chapa checkout URL
//   finalize(tx_ref)         -> server-side verify with Chapa -> payment (approved) + enrollment activation + receipt
// finalize() is called from the student's return page, Chapa's callback and Chapa's webhook; it is idempotent (row lock on
// the transaction, and a provider transaction can produce one payment only).
const db = require('../../db');
const config = require('../../config');
const settings = require('../settings');
const payments = require('../payments');
const chapa = require('./chapa');
const { conflict, notFound, AppError } = require('../../lib/errors');

const telebirrMerchant = {
  configured: () => false,
  status: 'not_connected', // needs Ethio Telecom merchant onboarding and the official API documentation
};

async function chapaAvailable(currency) {
  if (!chapa.configured()) return false;
  if (!(await settings.get('payments.chapa_enabled'))) return false;
  return ['ETB', 'USD'].includes(currency) && (await settings.get('payments.currencies')).includes(currency);
}

function status() {
  return {
    chapa: chapa.configured() ? (chapa.isTestKey() ? 'test' : 'live') : 'not_configured',
    chapaWebhook: Boolean(process.env.CHAPA_WEBHOOK_SECRET),
    telebirr: telebirrMerchant.status,
  };
}

async function start(user, enrollmentId, lang) {
  const e = await payments.enrollmentFor(user.id, enrollmentId);
  const b = await payments.billing(e);
  if (!b.payable) throw conflict(b.fullyPaid ? 'payments.already_paid' : 'payments.not_payable');
  if (b.hasOpen) throw conflict('payments.open_exists');
  if (!(await chapaAvailable(b.currency))) throw new AppError(400, 'payments.online_unavailable');
  // One unfinished checkout per enrollment at a time: reuse a recent one instead of creating duplicates.
  const recent = await db.one(
    `select * from academy.provider_transactions where enrollment_id = $1 and provider = 'chapa' and status = 'initialized'
        and created_at > now() - interval '30 minutes' and checkout_url is not null order by created_at desc limit 1`, [e.id]);
  if (recent && recent.amount === String(b.amount)) return recent.checkout_url;
  const txRef = chapa.newTxRef();
  await db.query(
    `insert into academy.provider_transactions (enrollment_id, provider, tx_ref, amount, currency) values ($1, 'chapa', $2, $3, $4)`,
    [e.id, txRef, b.amount, b.currency]);
  const [first, ...rest] = String(e.full_name || '').trim().split(/\s+/);
  try {
    const url = await chapa.initialize({
      txRef, amount: b.amount, currency: b.currency, email: e.email, firstName: first || 'Student', lastName: rest.join(' ') || first || 'Student',
      callbackUrl: `${config.appUrl}/api/webhooks/chapa/callback`, returnUrl: `${config.appUrl}/${lang}/payments/return?tx_ref=${encodeURIComponent(txRef)}`,
      title: await settings.get('academy.name'),
    });
    await db.query(`update academy.provider_transactions set checkout_url = $2 where tx_ref = $1`, [txRef, url]);
    return url;
  } catch (err) {
    await db.query(`update academy.provider_transactions set status = 'failed', last_error = $2 where tx_ref = $1`, [txRef, String(err.message).slice(0, 500)]);
    if (err instanceof chapa.ChapaError) throw new AppError(502, 'payments.online_failed');
    throw err;
  }
}

// Returns { state, paymentId? } where state is succeeded | failed | pending | mismatch | not_found.
async function finalize(txRef, { fetchImpl } = {}) {
  const tx = await db.one(`select * from academy.provider_transactions where tx_ref = $1`, [txRef]);
  if (!tx) throw notFound();
  if (tx.status === 'succeeded') return { state: 'succeeded', paymentId: tx.payment_id };
  const v = await chapa.verify(txRef, { amount: tx.amount, currency: tx.currency.trim() }, { fetchImpl });
  if (v.state === 'failed') {
    await db.query(`update academy.provider_transactions set status = 'failed', last_error = $2, verified_at = now() where id = $1 and status = 'initialized'`, [tx.id, 'Chapa reported the payment as failed']);
    return { state: 'failed' };
  }
  if (v.state === 'mismatch') {
    await db.query(`update academy.provider_transactions set last_error = $2 where id = $1`, [tx.id, `Verification mismatch: ${v.problems.join('; ')}`.slice(0, 500)]);
    return { state: 'mismatch' };
  }
  if (v.state !== 'success') return { state: v.state };

  const result = await db.tx(async q => {
    const locked = await q.one(`select * from academy.provider_transactions where id = $1 for update`, [tx.id]);
    if (locked.status === 'succeeded') return { state: 'succeeded', paymentId: locked.payment_id, already: true };
    const e = await q.one(`${payments.ENROLLMENT_SELECT} where e.id = $1 for update of e`, [tx.enrollment_id]);
    const b = await payments.billing(e, q);
    const payable = ['approved', 'active', 'completed'].includes(e.status);
    await payments.asActor(q, null, `Verified with Chapa (reference ${v.data.reference || '?'})`);
    // Paid, but the application was withdrawn or cancelled meanwhile: record the money, do NOT grant access, and leave it
    // for an administrator to refund or reinstate.
    const p = await q.one(
      `insert into academy.payments (enrollment_id, user_id, course_id, cohort_id, amount, currency, method, status, provider_reference,
                                     provider_transaction_id, months_covered, period_start, period_end, submitted_at, paid_at, verified_at,
                                     admin_note, metadata)
       values ($1, $2, $3, $4, $5, $6, 'chapa', $7, $8, $9, $10, $11, $12, now(), now(), case when $7 = 'approved' then now() end, $13, $14) returning *`,
      [e.id, e.user_id, e.course_id, e.cohort_id, tx.amount, tx.currency.trim(), payable ? 'approved' : 'pending', v.data.reference || null,
        txRef.toUpperCase(), b.months, b.nextStart, b.nextEnd,
        payable ? null : 'Paid online with Chapa, but the application is no longer approved. Refund or reinstate.',
        JSON.stringify({ provider: 'chapa', mode: v.data.mode || null, method: v.data.method || null })]);
    let receipt = null;
    if (payable) receipt = await payments.activateAndReceipt(q, null, p);
    await q.query(`update academy.provider_transactions set status = 'succeeded', payment_id = $2, provider_reference = $3, verified_at = now() where id = $1`,
      [tx.id, p.id, v.data.reference || null]);
    return { state: 'succeeded', paymentId: p.id, payment: p, receipt };
  });
  if (result.receipt) await payments.afterApproval(result.payment, result.receipt);
  return result;
}

// Webhook: authenticity first, then idempotency (unique event key), then re-verification through finalize().
async function handleChapaWebhook(rawBody, headers, { fetchImpl } = {}) {
  const ok = chapa.signatureValid(rawBody, headers);
  let body = null;
  try { body = JSON.parse(rawBody.toString('utf8')); } catch { body = null; }
  const key = body ? `${body.event || '?'}:${body.tx_ref || body.reference || '?'}:${body.status || '?'}` : `invalid:${Date.now()}`;
  const row = await db.one(
    `insert into academy.webhook_events (provider, event_key, signature_ok, payload) values ('chapa', $1, $2, $3)
     on conflict (provider, event_key) do update set signature_ok = excluded.signature_ok, payload = excluded.payload, received_at = now(), outcome = null
       where academy.webhook_events.outcome = 'error' or (not academy.webhook_events.signature_ok and excluded.signature_ok)
     returning id`, [key.slice(0, 200), ok, body ? JSON.stringify(body) : null]);
  if (!ok) return { status: 401, outcome: 'bad_signature' };
  if (!row) return { status: 200, outcome: 'duplicate' }; // already seen: acknowledge without doing anything again
  let outcome = 'ignored';
  if (body && body.tx_ref && /^charge\./.test(body.event || '')) {
    const tx = await db.one(`select id from academy.provider_transactions where tx_ref = $1`, [String(body.tx_ref)]);
    if (tx) {
      try { outcome = (await finalize(String(body.tx_ref), { fetchImpl })).state; } catch (err) {
        // Marked "error" so that Chapa's next delivery of this event is processed again (it retries for 72 hours).
        await db.query(`update academy.webhook_events set outcome = 'error' where id = $1`, [row.id]);
        if (err instanceof chapa.ChapaError && err.retryable) return { status: 503, outcome: 'error' };
        throw err;
      }
    } else outcome = 'unknown_tx';
  }
  await db.query(`update academy.webhook_events set outcome = $2 where id = $1`, [row.id, outcome]);
  return { status: 200, outcome };
}

// Daily: forget abandoned checkouts.
const expireStale = () => db.query(`update academy.provider_transactions set status = 'expired' where status = 'initialized' and created_at < now() - interval '2 days'`);

module.exports = { chapa, telebirrMerchant, chapaAvailable, status, start, finalize, handleChapaWebhook, expireStale };
