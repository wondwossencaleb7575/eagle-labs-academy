'use strict';
// Payments: students submit proof of a payment made outside the platform (bank transfer, Telebirr, cash...), an
// administrator verifies it, and approval activates the enrollment. Online providers (Chapa) create the same records
// after a server-side verification (see services/providers).
//
// Rules:
//   * The amount always comes from the enrollment's quote (copied from the course price plan when the student applied),
//     never from the browser. Each payment covers one billing period: 1 month (monthly plan) or the whole course.
//   * pending/under_review -> approved | rejected | cancelled; approved -> refunded (when fully refunded). The database
//     enforces the transitions and records every change in payment_events (migration 0005).
//   * Approval, enrollment activation and the receipt number happen in ONE transaction with row locks: a payment can be
//     approved once, an enrollment activated once, and receipt numbers have no gaps.
//   * Approval is always a person's decision. Automatic receipt checks only inform it.
const db = require('../db');
const config = require('../config');
const settings = require('./settings');
const storage = require('./storage');
const notifications = require('./notifications');
const receiptCheck = require('./receipt-check');
const filetypes = require('../lib/filetypes');
const { AppError, badRequest, conflict, notFound } = require('../lib/errors');

const STATUSES = ['pending', 'under_review', 'approved', 'rejected', 'cancelled', 'refunded'];
const OPEN = ['pending', 'under_review'];
const KINDS = ['bank_transfer', 'telebirr', 'cash', 'chapa', 'other'];
const EVIDENCE_TYPES = ['pdf', 'png', 'jpg', 'jpeg', 'webp'];
const toCents = receiptCheck.common.toCents;

// numeric string -> "1,000.00" (string arithmetic only)
function money(v) {
  const c = toCents(String(v ?? ''));
  return c == null ? String(v ?? '') : receiptCheck.common.formatCents(c);
}

// Every statement in a payment transaction runs with the actor (and an optional note) visible to the history trigger.
async function asActor(q, actorId, note = null) {
  await q.query(`select set_config('academy.actor', $1, true), set_config('academy.note', $2, true)`, [actorId || '', note ? String(note).slice(0, 1000) : '']);
}

// ---------------------------------------------------------------- payment methods (configured by admins)
const methods = ({ activeOnly = false } = {}) => db.many(
  `select * from academy.payment_methods ${activeOnly ? 'where is_active' : ''} order by position, name_en`);
async function method(id) {
  const m = await db.one(`select * from academy.payment_methods where id = $1`, [id]);
  if (!m) throw notFound();
  return m;
}
async function saveMethod(id, v) {
  const cols = ['kind', 'checker', 'name_en', 'name_am', 'instructions_en', 'instructions_am', 'account_name', 'account_number', 'currency', 'requires_reference', 'requires_evidence', 'is_active', 'position'];
  const vals = cols.map(c => v[c] ?? null);
  if (id) {
    const row = await db.one(`update academy.payment_methods set ${cols.map((c, i) => `${c} = $${i + 2}`).join(', ')} where id = $1 returning id`, [id, ...vals]);
    if (!row) throw notFound();
    return id;
  }
  return (await db.one(`insert into academy.payment_methods (${cols.join(', ')}) values (${cols.map((c, i) => `$${i + 1}`).join(', ')}) returning id`, vals)).id;
}
async function deleteMethod(id) {
  const used = await db.one(`select 1 as x from academy.payments where payment_method_id = $1 limit 1`, [id]);
  if (used) throw conflict('payments.method_in_use');
  await db.query(`delete from academy.payment_methods where id = $1`, [id]);
}

// ---------------------------------------------------------------- what a student owes
const ENROLLMENT_SELECT = `
  select e.*, co.name as cohort_name, co.starts_on, co.ends_on, c.slug as course_slug, u.full_name, u.email, u.locale,
         en.title as course_title_en, coalesce(nullif(am.title, ''), en.title) as course_title_am
    from academy.enrollments e
    join academy.cohorts co on co.id = e.cohort_id
    join academy.courses c on c.id = e.course_id
    join academy.users u on u.id = e.user_id
    left join academy.course_translations en on en.course_id = c.id and en.locale = 'en'
    left join academy.course_translations am on am.course_id = c.id and am.locale = 'am'`;

// Billing state of one enrollment: amount per period, months per period, paid-through date, next period, whether fully paid.
async function billing(enrollment, q = db) {
  const e = enrollment;
  const months = Number(e.quoted_months) || 1;
  const row = await q.one(
    `select max(period_end) as paid_through,
            count(*) filter (where status = 'approved')::int as approved_count,
            count(*) filter (where status in ('pending', 'under_review'))::int as open_count
       from academy.payments where enrollment_id = $1 and status in ('approved', 'pending', 'under_review')`, [e.id]);
  const approved = await q.one(`select max(period_end) as paid_through from academy.payments where enrollment_id = $1 and status = 'approved'`, [e.id]);
  const next = await q.one(
    `select greatest(coalesce($1::date + 1, $2::date, (now() at time zone 'Africa/Addis_Ababa')::date), coalesce($2::date, '1900-01-01'::date)) as start`,
    [row.paid_through, e.starts_on]);
  const end = await q.one(`select ($1::date + make_interval(months => $2) - interval '1 day')::date as d`, [next.start, months]);
  const fullyPaid = Boolean(approved.paid_through && e.ends_on && approved.paid_through >= e.ends_on);
  return {
    amount: e.quoted_amount, currency: e.quoted_currency || 'ETB', months,
    paidThrough: approved.paid_through, nextStart: next.start, nextEnd: end.d,
    hasOpen: row.open_count > 0, fullyPaid,
    payable: ['approved', 'active'].includes(e.status) && e.quoted_amount != null && Number(e.quoted_amount) > 0 && !fullyPaid,
  };
}

async function enrollmentFor(userId, enrollmentId) {
  const e = await db.one(`${ENROLLMENT_SELECT} where e.id = $1 and e.user_id = $2`, [enrollmentId, userId]);
  if (!e) throw notFound();
  return e;
}

// ---------------------------------------------------------------- student submits a payment
function normalizeReference(m, raw) {
  const s = String(raw || '').trim().replace(/\s+/g, ' ');
  if (!s) return { ref: null };
  if (m.checker === 'telebirr') {
    const id = receiptCheck.telebirr.normalizeReference(s);
    return id ? { ref: id } : { error: 'payments.bad_telebirr_ref' };
  }
  if (m.checker === 'cbe') {
    const r = receiptCheck.cbe.normalizeReference(s);
    if (!r) return { error: 'payments.bad_cbe_ref' };
    return { ref: r.kind === 'ft' ? r.ref : r.id };
  }
  if (s.length < 3 || s.length > 120 || /[<>]/.test(s)) return { error: 'payments.bad_reference' };
  return { ref: s };
}

async function submit(user, enrollmentId, { methodId, reference, file }) {
  const e = await enrollmentFor(user.id, enrollmentId);
  const b = await billing(e);
  if (!b.payable) throw conflict(b.fullyPaid ? 'payments.already_paid' : 'payments.not_payable');
  if (b.hasOpen) throw conflict('payments.open_exists');
  const m = await db.one(`select * from academy.payment_methods where id = $1 and is_active`, [methodId]);
  if (!m) throw badRequest('payments.choose_method');
  const currencies = await settings.get('payments.currencies');
  if (m.currency !== b.currency || !currencies.includes(m.currency)) throw badRequest('payments.method_currency');
  if (m.kind === 'chapa') throw badRequest('payments.use_checkout');
  const nr = normalizeReference(m, reference);
  if (nr.error) throw badRequest(nr.error);
  if (m.requires_reference && !nr.ref) throw badRequest('payments.reference_required');
  if (m.requires_evidence && !file) throw badRequest('payments.evidence_required');

  let evidence = null;
  if (file) {
    if (!storage.enabled()) throw new AppError(503, 'uploads.disabled');
    const type = filetypes.identify(file.filename, file.buffer, EVIDENCE_TYPES);
    if (!type) throw badRequest('payments.evidence_type');
    const name = filetypes.safeName(file.filename);
    const stored = await storage.put(`payments/${e.id}`, name, file.buffer, type.mime);
    evidence = { bucket: stored.bucket, key: stored.key, mime: type.mime, name };
  }

  let payment;
  try {
    payment = await db.tx(async q => {
      await asActor(q, user.id);
      await q.one(`select id from academy.enrollments where id = $1 for update`, [e.id]);
      const fresh = await billing(await q.one(`${ENROLLMENT_SELECT} where e.id = $1`, [e.id]), q);
      if (!fresh.payable) throw conflict('payments.not_payable');
      return q.one(
        `insert into academy.payments (enrollment_id, user_id, course_id, cohort_id, amount, currency, method, payment_method_id, status,
                                       provider_reference, months_covered, period_start, period_end,
                                       evidence_bucket, evidence_key, evidence_mime, evidence_name, submitted_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8, 'pending', $9, $10, $11, $12, $13, $14, $15, $16, now()) returning *`,
        [e.id, user.id, e.course_id, e.cohort_id, fresh.amount, fresh.currency, m.kind, m.id, nr.ref, fresh.months, fresh.nextStart, fresh.nextEnd,
          evidence?.bucket || null, evidence?.key || null, evidence?.mime || null, evidence?.name || null]);
    });
  } catch (err) {
    if (err.code === '23505') throw conflict(/reference|provider_tx/.test(err.constraint || '') ? 'payments.reference_used' : 'payments.open_exists');
    throw err;
  }
  if (m.checker && nr.ref) await queueCheck(payment, m.checker, user.id);
  const admins = (await db.many(`select user_id from academy.user_roles where role = 'admin'`)).map(r => r.user_id);
  await notifications.notify(admins, {
    kind: 'payment.submitted', link: `/admin/payments/${payment.id}`,
    build: t => ({ title: t('notify.payment_submitted', { name: e.full_name, amount: money(payment.amount), currency: payment.currency }), body: e.course_title_en }),
  });
  return payment;
}

async function cancelOwn(user, paymentId) {
  return db.tx(async q => {
    await asActor(q, user.id, 'cancelled by the student');
    const p = await q.one(`select * from academy.payments where id = $1 and user_id = $2 for update`, [paymentId, user.id]);
    if (!p) throw notFound();
    if (!OPEN.includes(p.status)) throw conflict('payments.wrong_status');
    await q.query(`update academy.payments set status = 'cancelled' where id = $1`, [p.id]);
    return p;
  });
}

// ---------------------------------------------------------------- automatic receipt checks (Telebirr / CBE)
// Mode (RECEIPT_CHECK_MODE): "relay" (default) - a relay running in Ethiopia fetches the receipts (Telebirr only
// answers Ethiopian networks); "direct" - this server fetches them itself (only works when hosted in Ethiopia);
// "off" - no automatic checks.
const checkMode = () => (['relay', 'direct', 'off'].includes(process.env.RECEIPT_CHECK_MODE) ? process.env.RECEIPT_CHECK_MODE : 'relay');

async function queueCheck(payment, provider, actorId) {
  if (checkMode() === 'off' || !payment.provider_reference) return null;
  const row = await db.one(
    `insert into academy.receipt_checks (payment_id, provider, reference, requested_by) values ($1, $2, $3, $4) returning id`,
    [payment.id, provider, payment.provider_reference, actorId || null]);
  if (checkMode() === 'direct') {
    try { await runCheck(row.id); } catch (err) { console.error(JSON.stringify({ level: 'error', msg: 'receipt check failed', err: err.message })); }
  }
  return row.id;
}

async function expectationFor(paymentId) {
  const p = await db.one(
    `select p.*, m.account_name, m.account_number, e.created_at as applied_at
       from academy.payments p left join academy.payment_methods m on m.id = p.payment_method_id
       join academy.enrollments e on e.id = p.enrollment_id where p.id = $1`, [paymentId]);
  return {
    p,
    expect: {
      amount: p.amount, currency: p.currency,
      receiverNames: [p.account_name].filter(Boolean), receiverAccounts: [p.account_number].filter(Boolean),
      notBefore: p.applied_at, maxAgeDays: await settings.get('payments.receipt_max_age_days'),
    },
  };
}

// Stores a checker result on the check and on the payment. A transaction id already used by another live payment is
// reported as a duplicate (the unique index refuses it).
async function storeResult(checkId, result) {
  const c = await db.one(`select * from academy.receipt_checks where id = $1`, [checkId]);
  if (!c) throw notFound();
  let outcome = result.outcome;
  const clean = { ...result, raw: undefined };
  if (result.transactionId) {
    try {
      await db.query(`update academy.payments set provider_transaction_id = $2 where id = $1 and status in ('pending', 'under_review')`, [c.payment_id, result.transactionId]);
    } catch (err) {
      if (err.code !== '23505') throw err;
      outcome = 'duplicate';
      clean.outcome = 'duplicate';
      clean.message = 'This transaction was already used for another payment.';
    }
  }
  await db.query(`update academy.receipt_checks set status = 'done', outcome = $2, result = $3, completed_at = now() where id = $1`, [checkId, outcome, JSON.stringify(clean)]);
  await db.query(`update academy.payments set check_outcome = $2, check_result = $3, checked_at = now() where id = $1`, [c.payment_id, outcome, JSON.stringify(clean)]);
  return { outcome, result: clean };
}

async function runCheck(checkId, { body, fetchImpl } = {}) {
  const c = await db.one(`select * from academy.receipt_checks where id = $1`, [checkId]);
  if (!c) throw notFound();
  const { expect } = await expectationFor(c.payment_id);
  const result = await receiptCheck.check({ provider: c.provider, reference: c.reference, expect }, { body, fetchImpl });
  return storeResult(checkId, result);
}

// Relay protocol: claim up to N queued checks (re-offer ones claimed > 10 minutes ago), then post each raw answer back.
async function claimChecks(limit = 5) {
  return db.many(
    `update academy.receipt_checks set status = 'claimed', claimed_at = now(), attempts = attempts + 1
      where id in (select id from academy.receipt_checks
                    where (status = 'queued' or (status = 'claimed' and claimed_at < now() - interval '10 minutes')) and attempts < 5
                    order by requested_at limit $1 for update skip locked)
      returning id, provider, reference`, [Math.min(Math.max(1, limit), 20)]);
}
async function completeCheck(checkId, { body, error }) {
  const c = await db.one(`select * from academy.receipt_checks where id = $1 and status = 'claimed'`, [checkId]);
  if (!c) throw notFound();
  if (error) {
    const outcome = 'unreachable';
    const result = { outcome, message: `Relay could not reach the provider: ${String(error).slice(0, 200)}` };
    const final = c.attempts >= 5;
    await db.query(`update academy.receipt_checks set status = $2, outcome = $3, result = $4, completed_at = case when $5 then now() end where id = $1`,
      [c.id, final ? 'failed' : 'queued', outcome, JSON.stringify(result), final]);
    if (final) await db.query(`update academy.payments set check_outcome = $2, check_result = $3, checked_at = now() where id = $1`, [c.payment_id, outcome, JSON.stringify(result)]);
    return { outcome };
  }
  return runCheck(c.id, { body: String(body ?? '') });
}

// ---------------------------------------------------------------- administrator decisions
async function nextReceiptNumber(q) {
  const year = (await q.one(`select extract(year from now() at time zone 'Africa/Addis_Ababa')::int as y`)).y;
  const n = (await q.one(
    `insert into academy.receipt_counters (year, last) values ($1, 1)
     on conflict (year) do update set last = academy.receipt_counters.last + 1 returning last`, [year])).last;
  return `EL-${year}-${String(n).padStart(6, '0')}`;
}

// Inside a transaction, for a payment that is now approved: activate the enrollment if it was waiting for payment, and
// issue the receipt. `actor` may be null for payments verified with a provider's API (Chapa).
async function activateAndReceipt(q, actor, p) {
  const e = await q.one(`select * from academy.enrollments where id = $1 for update`, [p.enrollment_id]);
  let activated = false;
  if (e.status === 'approved') {
    await q.query(`update academy.enrollments set status = 'active', decided_by = coalesce($2, decided_by), decided_at = now() where id = $1`, [e.id, actor?.id || null]);
    await q.query(`insert into academy.enrollment_events (enrollment_id, from_status, to_status, actor_id, message) values ($1, 'approved', 'active', $2, $3)`,
      [e.id, actor?.id || null, 'Payment verified']);
    activated = true;
  }
  const number = await nextReceiptNumber(q);
  await q.query(`insert into academy.receipts (payment_id, number, issued_by) values ($1, $2, $3)`, [p.id, number, actor?.id || null]);
  return { activated, number, enrollment: e };
}

// Inside a transaction, with the payment row locked: approve, activate the enrollment if needed, issue the receipt.
async function approveLocked(q, actor, p, note) {
  if (!OPEN.includes(p.status)) throw conflict('payments.wrong_status');
  const e = await q.one(`select status from academy.enrollments where id = $1 for update`, [p.enrollment_id]);
  if (!['approved', 'active', 'completed'].includes(e.status)) throw conflict('payments.enrollment_not_payable');
  await asActor(q, actor.id, note);
  await q.query(
    `update academy.payments set status = 'approved', verified_at = now(), verified_by = $2, paid_at = coalesce(paid_at, now()),
            admin_note = coalesce($3, admin_note) where id = $1`, [p.id, actor.id, note]);
  return activateAndReceipt(q, actor, p);
}

async function afterApproval(p, { activated, number }) {
  const e = await db.one(`${ENROLLMENT_SELECT} where e.id = $1`, [p.enrollment_id]);
  await notifications.notify([p.user_id], {
    kind: 'payment.approved', link: `/payments/${p.id}`, email: true, category: 'payment',
    build: t => ({ title: t('notify.payment_approved', { amount: money(p.amount), currency: p.currency }), body: t('notify.payment_approved_body', { number, course: e.course_title_en }) }),
  });
  if (activated) {
    await notifications.notify([p.user_id], {
      kind: 'enrollment.active', link: `/learn/${e.course_slug}`, email: true, category: 'enrollment',
      build: t => ({ title: t('notify.enrollment_active', { course: e.course_title_en }), body: t('notify.enrollment_active_body', { cohort: e.cohort_name }) }),
    });
  }
}

async function approve(actor, paymentId, note = null) {
  const r = await db.tx(async q => {
    const p = await q.one(`select * from academy.payments where id = $1 for update`, [paymentId]);
    if (!p) throw notFound();
    return { p, ...(await approveLocked(q, actor, p, note)) };
  });
  await afterApproval(r.p, r);
  return r;
}

async function reject(actor, paymentId, reason) {
  if (!reason || reason.length < 3) throw badRequest('payments.reason_required');
  const p = await db.tx(async q => {
    await asActor(q, actor.id, reason);
    const row = await q.one(`select * from academy.payments where id = $1 for update`, [paymentId]);
    if (!row) throw notFound();
    if (!OPEN.includes(row.status)) throw conflict('payments.wrong_status');
    await q.query(`update academy.payments set status = 'rejected', verified_at = now(), verified_by = $2, rejection_reason = $3 where id = $1`, [row.id, actor.id, reason]);
    return row;
  });
  await notifications.notify([p.user_id], {
    kind: 'payment.rejected', link: `/payments/${p.id}`, email: true, category: 'payment',
    build: t => ({ title: t('notify.payment_rejected', { amount: money(p.amount), currency: p.currency }), body: reason }),
  });
  return p;
}

async function setUnderReview(actor, paymentId, back = false) {
  return db.tx(async q => {
    await asActor(q, actor.id);
    const p = await q.one(`select * from academy.payments where id = $1 for update`, [paymentId]);
    if (!p) throw notFound();
    const [from, to] = back ? ['under_review', 'pending'] : ['pending', 'under_review'];
    if (p.status !== from) throw conflict('payments.wrong_status');
    await q.query(`update academy.payments set status = $2 where id = $1`, [p.id, to]);
  });
}

async function cancelByAdmin(actor, paymentId, reason) {
  return db.tx(async q => {
    await asActor(q, actor.id, reason || 'cancelled by an administrator');
    const p = await q.one(`select * from academy.payments where id = $1 for update`, [paymentId]);
    if (!p) throw notFound();
    if (!OPEN.includes(p.status)) throw conflict('payments.wrong_status');
    await q.query(`update academy.payments set status = 'cancelled' where id = $1`, [p.id]);
  });
}

const setNote = (paymentId, note) => db.query(`update academy.payments set admin_note = $2 where id = $1`, [paymentId, note || null]);

// Records a refund (partial or full). Optionally cancels the enrollment (removes course access).
async function refund(actor, paymentId, { amount, reason, reference, cancelEnrollment }) {
  const cents = toCents(String(amount ?? ''));
  if (!cents) throw badRequest('payments.refund_amount');
  if (!reason || reason.length < 3) throw badRequest('payments.reason_required');
  const r = await db.tx(async q => {
    await asActor(q, actor.id, reason);
    const p = await q.one(`select * from academy.payments where id = $1 for update`, [paymentId]);
    if (!p) throw notFound();
    if (p.status !== 'approved') throw conflict('payments.wrong_status');
    const left = toCents(p.amount) - toCents(p.refunded_amount);
    if (cents > left) throw badRequest('payments.refund_too_much', { max: receiptCheck.common.formatCents(left) });
    const amt = (cents / 100).toFixed(2);
    await q.query(`insert into academy.refunds (payment_id, amount, currency, reason, reference, recorded_by) values ($1, $2, $3, $4, $5, $6)`,
      [p.id, amt, p.currency, reason, reference || null, actor.id]);
    const full = cents === left;
    await q.query(`update academy.payments set refunded_amount = refunded_amount + $2::numeric, status = case when $3 then 'refunded' else status end where id = $1`, [p.id, amt, full]);
    let cancelled = false;
    if (cancelEnrollment) {
      const e = await q.one(`select * from academy.enrollments where id = $1 for update`, [p.enrollment_id]);
      if (['approved', 'active'].includes(e.status)) {
        await q.query(`update academy.enrollments set status = 'cancelled', decided_by = $2, decided_at = now() where id = $1`, [e.id, actor.id]);
        await q.query(`insert into academy.enrollment_events (enrollment_id, from_status, to_status, actor_id, message) values ($1, $2, 'cancelled', $3, $4)`,
          [e.id, e.status, actor.id, `Refund: ${reason}`]);
        cancelled = true;
      }
    }
    return { p, amount: amt, full, cancelled };
  });
  await notifications.notify([r.p.user_id], {
    kind: 'payment.refunded', link: `/payments/${r.p.id}`, email: true, category: 'payment',
    build: t => ({ title: t('notify.payment_refunded', { amount: money(r.amount), currency: r.p.currency }), body: reason }),
  });
  return r;
}

// An administrator records a payment received outside the platform (cash, bank) and approves it at once.
async function recordManual(actor, enrollmentId, { methodId, kind, amount, reference, note }) {
  const e = await db.one(`${ENROLLMENT_SELECT} where e.id = $1`, [enrollmentId]);
  if (!e) throw notFound();
  const b = await billing(e);
  if (!['approved', 'active'].includes(e.status)) throw conflict('payments.enrollment_not_payable');
  if (b.hasOpen) throw conflict('payments.open_exists');
  const m = methodId ? await db.one(`select * from academy.payment_methods where id = $1`, [methodId]) : null;
  const amt = amount ? toCents(String(amount)) : toCents(String(e.quoted_amount ?? ''));
  if (!amt) throw badRequest('payments.amount_required');
  const ref = reference ? String(reference).trim().slice(0, 120) : null;
  try {
    const r = await db.tx(async q => {
      await asActor(q, actor.id, note || 'recorded by an administrator');
      await q.one(`select id from academy.enrollments where id = $1 for update`, [e.id]);
      const p = await q.one(
        `insert into academy.payments (enrollment_id, user_id, course_id, cohort_id, amount, currency, method, payment_method_id, status,
                                       provider_reference, months_covered, period_start, period_end, submitted_at, recorded_by, metadata)
         values ($1, $2, $3, $4, $5, $6, $7, $8, 'pending', $9, $10, $11, $12, now(), $13, '{"recorded_manually":true}') returning *`,
        [e.id, e.user_id, e.course_id, e.cohort_id, (amt / 100).toFixed(2), b.currency, m ? m.kind : (KINDS.includes(kind) ? kind : 'cash'), m?.id || null,
          ref, b.months, b.nextStart, b.nextEnd, actor.id]);
      return { p, ...(await approveLocked(q, actor, p, note)) };
    });
    await afterApproval(r.p, r);
    return r;
  } catch (err) {
    if (err.code === '23505') throw conflict('payments.reference_used');
    throw err;
  }
}

// ---------------------------------------------------------------- reading
const PAY_SELECT = `
  select p.*, m.name_en as method_name_en, coalesce(nullif(m.name_am, ''), m.name_en) as method_name_am, m.checker,
         u.full_name, u.email, co.name as cohort_name, c.slug as course_slug,
         en.title as course_title_en, coalesce(nullif(am.title, ''), en.title) as course_title_am,
         r.number as receipt_number, r.issued_at as receipt_issued_at, v.full_name as verified_by_name
    from academy.payments p
    join academy.users u on u.id = p.user_id
    join academy.cohorts co on co.id = p.cohort_id
    join academy.courses c on c.id = p.course_id
    left join academy.payment_methods m on m.id = p.payment_method_id
    left join academy.course_translations en on en.course_id = c.id and en.locale = 'en'
    left join academy.course_translations am on am.course_id = c.id and am.locale = 'am'
    left join academy.receipts r on r.payment_id = p.id
    left join academy.users v on v.id = p.verified_by`;

const listForUser = userId => db.many(`${PAY_SELECT} where p.user_id = $1 order by p.submitted_at desc`, [userId]);
const listForEnrollment = enrollmentId => db.many(`${PAY_SELECT} where p.enrollment_id = $1 order by p.submitted_at desc`, [enrollmentId]);

async function get(id, { userId = null } = {}) {
  const p = await db.one(`${PAY_SELECT} where p.id = $1 ${userId ? 'and p.user_id = $2' : ''}`, userId ? [id, userId] : [id]);
  if (!p) throw notFound();
  [p.events, p.refunds, p.checks] = await Promise.all([
    db.many(`select ev.*, u.full_name as actor_name from academy.payment_events ev left join academy.users u on u.id = ev.actor_id where ev.payment_id = $1 order by ev.id`, [id]),
    db.many(`select rf.*, u.full_name as actor_name from academy.refunds rf left join academy.users u on u.id = rf.recorded_by where rf.payment_id = $1 order by rf.created_at`, [id]),
    db.many(`select * from academy.receipt_checks where payment_id = $1 order by requested_at desc limit 5`, [id]),
  ]);
  return p;
}

async function adminList({ status = '', courseId = '', method = '', q = '', from = '', to = '', page = 1, perPage = 30 } = {}) {
  const params = [], where = [];
  // every "?" in a condition refers to the same (newly added) parameter
  const add = (sql, v) => { params.push(v); where.push(sql.replace(/\?/g, `$${params.length}`)); };
  if (STATUSES.includes(status)) add('p.status = ?', status);
  if (courseId) add('p.course_id = ?', courseId);
  if (KINDS.includes(method) || method === 'manual') add('p.method = ?', method);
  if (q) add('(u.full_name ilike ? or u.email ilike ? or p.provider_reference ilike ? or r.number ilike ?)', `%${q.replace(/[\\%_]/g, m => `\\${m}`)}%`);
  if (from) add(`p.submitted_at >= (?::date)::timestamp at time zone 'Africa/Addis_Ababa'`, from);
  if (to) add(`p.submitted_at < ((?::date + 1)::timestamp at time zone 'Africa/Addis_Ababa')`, to);
  params.push(perPage + 1, (page - 1) * perPage);
  return db.many(`${PAY_SELECT} ${where.length ? `where ${where.join(' and ')}` : ''}
    order by case p.status when 'pending' then 0 when 'under_review' then 1 else 2 end, p.submitted_at desc
    limit $${params.length - 1} offset $${params.length}`, params);
}

const counts = () => db.one(
  `select count(*) filter (where status = 'pending')::int as pending, count(*) filter (where status = 'under_review')::int as under_review,
          count(*) filter (where status = 'approved' and verified_at > now() - interval '30 days')::int as approved_30d
     from academy.payments`);

async function evidenceFor(paymentId, { userId = null } = {}) {
  const p = await db.one(`select * from academy.payments where id = $1 ${userId ? 'and user_id = $2' : ''}`, userId ? [paymentId, userId] : [paymentId]);
  if (!p || !p.evidence_key) throw notFound();
  return p;
}

// ---------------------------------------------------------------- reminders (daily cron)
// Active monthly-plan students whose paid period ends within N days, while the course continues, get one reminder per period.
async function sendPaymentReminders() {
  const days = await settings.get('payments.reminder_days');
  if (!days) return 0;
  const rows = await db.many(
    `select e.id, e.user_id, e.quoted_amount, e.quoted_currency, t.paid_through
       from academy.enrollments e
       join academy.cohorts co on co.id = e.cohort_id
       join lateral (select max(period_end) as paid_through from academy.payments p where p.enrollment_id = e.id and p.status = 'approved') t on true
      where e.status = 'active' and t.paid_through is not null and co.ends_on is not null and t.paid_through < co.ends_on
        and t.paid_through - $1::int <= (now() at time zone 'Africa/Addis_Ababa')::date
        and not exists (select 1 from academy.payments p where p.enrollment_id = e.id and p.status in ('pending', 'under_review'))`, [days]);
  let sent = 0;
  for (const r of rows) {
    const link = `/applications/${r.id}?due=${r.paid_through}#pay`;
    const exists = await db.one(`select 1 as x from academy.notifications where user_id = $1 and kind = 'payment.due' and link like $2 limit 1`, [r.user_id, `%${link}`]);
    if (exists) continue;
    await notifications.notify([r.user_id], {
      kind: 'payment.due', link, email: true, category: 'reminder',
      build: t => ({ title: t('notify.payment_due', { date: r.paid_through }), body: t('notify.payment_due_body', { amount: money(r.quoted_amount), currency: r.quoted_currency || 'ETB' }) }),
    });
    sent++;
  }
  return sent;
}

module.exports = {
  activateAndReceipt, afterApproval, asActor, nextReceiptNumber,
  STATUSES, OPEN, KINDS, EVIDENCE_TYPES, money, methods, method, saveMethod, deleteMethod, billing, enrollmentFor, submit, cancelOwn,
  checkMode, queueCheck, runCheck, claimChecks, completeCheck, expectationFor, approve, reject, setUnderReview, cancelByAdmin, setNote,
  refund, recordManual, listForUser, listForEnrollment, get, adminList, counts, evidenceFor, sendPaymentReminders, ENROLLMENT_SELECT,
};
