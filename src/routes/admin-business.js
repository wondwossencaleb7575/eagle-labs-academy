'use strict';
// Administration: payments, payment methods and platform settings. Mounted inside routes/admin.js, so every route
// here already requires the admin role, is never cached and is rate-limited.
const express = require('express');
const db = require('../db');
const payments = require('../services/payments');
const settings = require('../services/settings');
const providers = require('../services/providers');
const certificates = require('../services/certificates');
const analytics = require('../services/analytics');
const storage = require('../services/storage');
const documents = require('../services/documents');
const { audit } = require('../services/audit');
const { Form, clean, isUuid, page: pageNum } = require('../lib/validate');
const { AppError, notFound } = require('../lib/errors');

const router = express.Router();
for (const p of ['pid', 'mid', 'cid', 'eid', 'courseId', 'cohortId']) router.param(p, (req, res, next, id) => (isUuid(id) ? next() : next(notFound())));

const app = (view, data, status = 200) => [`pages/admin/${view}`, data, { layout: 'layouts/app', status }];
const back = (res, path) => res.redirect(303, res.locals.href(`/admin${path}`));
async function attempt(res, path, fn) {
  try { await fn(); } catch (err) {
    if (!(err instanceof AppError) || err.status >= 500) throw err;
    res.flash('error', err.key, err.vars);
  }
  back(res, path);
}
const courseOptions = () => db.many(`select c.id, t.title from academy.courses c join academy.course_translations t on t.course_id = c.id and t.locale = 'en' order by t.title`);
const dateParam = v => (/^\d{4}-\d{2}-\d{2}$/.test(clean(v)) ? clean(v) : '');

// ---------------------------------------------------------------- payments
router.get('/payments', async (req, res) => {
  const filters = {
    status: payments.STATUSES.includes(req.query.status) ? req.query.status : '',
    courseId: isUuid(req.query.course) ? req.query.course : '',
    method: [...payments.KINDS, 'manual'].includes(req.query.method) ? req.query.method : '',
    q: clean(req.query.q).slice(0, 80), from: dateParam(req.query.from), to: dateParam(req.query.to),
  };
  const page = pageNum(req.query.page);
  const [rows, counts, courseList] = await Promise.all([
    payments.adminList({ ...filters, page }), payments.counts(),
    db.many(`select c.id, t.title from academy.courses c join academy.course_translations t on t.course_id = c.id and t.locale = 'en' order by t.title`),
  ]);
  res.page(...app('payments', { title: res.locals.t('admin.payments.title'), rows: rows.slice(0, 30), hasNext: rows.length > 30, page, filters, counts, courseList, nav: 'admin-payments' }));
});

router.get('/payments/:pid', async (req, res) => {
  const p = await payments.get(req.params.pid);
  const { expect } = await payments.expectationFor(p.id);
  const others = await db.many(`select id, status, provider_reference, submitted_at from academy.payments
    where id <> $1 and user_id <> $2 and provider_reference is not null and upper(provider_reference) = upper($3) order by submitted_at desc limit 5`, [p.id, p.user_id, p.provider_reference || '']);
  res.page(...app('payment', { title: res.locals.t('admin.payments.detail'), p, expect, others, checkMode: payments.checkMode(), nav: 'admin-payments' }));
});

const decide = (name, fn) => router.post(`/payments/:pid/${name}`, (req, res) => attempt(res, `/payments/${req.params.pid}`, async () => {
  const f = new Form(req.body);
  const text = f.text('reason', { max: 1000, multiline: true });
  const note = f.text('note', { max: 1000, multiline: true });
  if (!f.ok) throw new AppError(400, Object.values(f.errors)[0]);
  const detail = await fn(req, { text, note });
  await audit(null, req, `payment.${name}`, 'payment', req.params.pid, detail || { reason: text || undefined });
  res.flash('success', `admin.payments.done_${name}`, detail && detail.number ? { number: detail.number } : {});
}));
decide('approve', async (req, { note }) => {
  const r = await payments.approve(req.user, req.params.pid, note);
  return { receipt: r.number, number: r.number, activated: r.activated, amount: r.p.amount, currency: r.p.currency };
});
decide('reject', (req, { text }) => payments.reject(req.user, req.params.pid, text).then(() => ({ reason: text })));
decide('review', req => payments.setUnderReview(req.user, req.params.pid, false));
decide('unreview', req => payments.setUnderReview(req.user, req.params.pid, true));
decide('cancel', (req, { text }) => payments.cancelByAdmin(req.user, req.params.pid, text).then(() => ({ reason: text })));

router.post('/payments/:pid/note', (req, res) => attempt(res, `/payments/${req.params.pid}`, async () => {
  const f = new Form(req.body);
  const note = f.text('admin_note', { max: 4000, multiline: true });
  if (!f.ok) throw new AppError(400, 'validation.too_long');
  await payments.get(req.params.pid);
  await payments.setNote(req.params.pid, note);
  await audit(null, req, 'payment.note', 'payment', req.params.pid);
  res.flash('success', 'admin.payments.note_saved');
}));

router.post('/payments/:pid/refund', (req, res) => attempt(res, `/payments/${req.params.pid}`, async () => {
  const f = new Form(req.body);
  const amount = f.money('amount', { required: true, max: 10000000 });
  const reason = f.text('reason', { required: true, min: 3, max: 1000, multiline: true });
  const reference = f.text('reference', { max: 120 });
  const cancelEnrollment = f.bool('cancel_enrollment');
  if (!f.ok) throw new AppError(400, Object.values(f.errors)[0]);
  const r = await payments.refund(req.user, req.params.pid, { amount, reason, reference, cancelEnrollment });
  await audit(null, req, 'payment.refund', 'payment', req.params.pid, { amount: r.amount, currency: r.p.currency, full: r.full, enrollmentCancelled: r.cancelled, reason });
  res.flash('success', 'admin.payments.done_refund');
}));

router.post('/payments/:pid/check', (req, res) => attempt(res, `/payments/${req.params.pid}`, async () => {
  const p = await payments.get(req.params.pid);
  if (!p.checker || !p.provider_reference) throw new AppError(400, 'admin.payments.no_checker');
  if (payments.checkMode() === 'off') throw new AppError(400, 'admin.payments.checks_off');
  await payments.queueCheck(p, p.checker, req.user.id);
  await audit(null, req, 'payment.check_requested', 'payment', p.id);
  res.flash('success', payments.checkMode() === 'direct' ? 'admin.payments.check_done' : 'admin.payments.check_queued');
}));

router.get('/payments/:pid/evidence', async (req, res) => {
  const p = await payments.evidenceFor(req.params.pid);
  await storage.send(res, p.evidence_key, { mime: p.evidence_mime, name: p.evidence_name, inline: true });
});

router.get('/payments/:pid/receipt.pdf', async (req, res) => {
  const p = await payments.get(req.params.pid);
  if (!p.receipt_number) throw notFound();
  const pdf = await documents.receiptPdf(p, await settings.all(), payments.money);
  res.set({ 'Content-Type': 'application/pdf', 'Content-Disposition': `inline; filename="receipt-${p.receipt_number}.pdf"` });
  res.send(pdf);
});

// ---------------------------------------------------------------- payment methods
function methodForm(body) {
  const f = new Form(body);
  f.oneOf('kind', payments.KINDS.filter(k => k !== 'chapa'));
  const checker = clean(body.checker);
  f.values.checker = ['telebirr', 'cbe'].includes(checker) ? checker : null;
  f.text('name_en', { required: true, max: 80 }); f.text('name_am', { max: 80 });
  f.text('instructions_en', { max: 4000, multiline: true }); f.text('instructions_am', { max: 4000, multiline: true });
  f.text('account_name', { max: 120 }); f.text('account_number', { max: 60 });
  f.oneOf('currency', settings.CURRENCIES);
  f.bool('requires_reference'); f.bool('requires_evidence'); f.bool('is_active');
  f.int('position', { min: 0, max: 999 });
  if (f.values.position == null) f.values.position = 0;
  if (f.values.checker && !f.values.account_name && !f.values.account_number) f.fail('account_name', 'admin.methods.checker_needs_account');
  if (f.values.checker && !f.values.requires_reference) f.values.requires_reference = true;
  return f;
}
router.get('/payment-methods', async (req, res) => {
  res.page(...app('payment-methods', { title: res.locals.t('admin.methods.title'), rows: await payments.methods(), nav: 'admin-settings' }));
});
router.get('/payment-methods/new', (req, res) => res.page(...app('payment-method', { title: res.locals.t('admin.methods.new'), m: null,
  form: { values: { kind: 'bank_transfer', currency: 'ETB', requires_reference: true, is_active: false, position: 0 }, errors: {} }, nav: 'admin-settings' })));
router.get('/payment-methods/:mid', async (req, res) => {
  const m = await payments.method(req.params.mid);
  res.page(...app('payment-method', { title: m.name_en, m, form: { values: m, errors: {} }, nav: 'admin-settings' }));
});
async function saveMethod(req, res, id) {
  const f = methodForm(req.body);
  if (!f.ok) return res.page(...app('payment-method', { title: res.locals.t('admin.methods.new'), m: id ? { id } : null, form: f, nav: 'admin-settings' }, 422));
  const saved = await payments.saveMethod(id, f.values);
  await audit(null, req, id ? 'payment_method.update' : 'payment_method.create', 'payment_method', saved,
    { name: f.values.name_en, active: f.values.is_active, account_name: f.values.account_name, account_number: f.values.account_number });
  res.flash('success', 'builder.saved');
  back(res, '/payment-methods');
}
router.post('/payment-methods', (req, res) => saveMethod(req, res, null));
router.post('/payment-methods/:mid', async (req, res) => { await payments.method(req.params.mid); return saveMethod(req, res, req.params.mid); });
router.post('/payment-methods/:mid/delete', (req, res) => attempt(res, '/payment-methods', async () => {
  const m = await payments.method(req.params.mid);
  await payments.deleteMethod(m.id);
  await audit(null, req, 'payment_method.delete', 'payment_method', m.id, { name: m.name_en });
  res.flash('success', 'builder.deleted');
}));

// ---------------------------------------------------------------- settings
router.get('/settings', async (req, res) => {
  const group = settings.GROUPS.includes(req.query.group) ? req.query.group : 'academy';
  res.page(...app('settings', { title: res.locals.t('admin.settings.title'), group, groups: settings.GROUPS, defs: settings.DEFINITIONS, values: await settings.all(), errors: {}, providerStatus: providers.status(), nav: 'admin-settings' }));
});
router.post('/settings/:group', async (req, res) => {
  const group = settings.GROUPS.includes(req.params.group) ? req.params.group : null;
  if (!group) throw notFound();
  const { values, errors } = settings.validate(group, req.body);
  if (Object.keys(errors).length) {
    return res.page(...app('settings', { title: res.locals.t('admin.settings.title'), group, groups: settings.GROUPS, defs: settings.DEFINITIONS,
      values: { ...(await settings.all()), ...values }, errors, providerStatus: providers.status(), nav: 'admin-settings' }, 422));
  }
  const changed = await settings.save(req.user, values, { audit, req });
  res.flash('success', Object.keys(changed).length ? 'admin.settings.saved' : 'admin.settings.unchanged');
  back(res, `/settings?group=${group}`);
});

// ---------------------------------------------------------------- email log
router.get('/emails', async (req, res) => {
  const mailer = require('../services/mailer');
  const filters = { status: ['sent', 'failed', 'skipped', 'queued'].includes(req.query.status) ? req.query.status : '' };
  const page = pageNum(req.query.page);
  const [rows, counts] = await Promise.all([mailer.log({ ...filters, page }), mailer.logCounts()]);
  res.page(...app('emails', { title: res.locals.t('admin.emails.title'), rows: rows.slice(0, 50), hasNext: rows.length > 50, page, filters, counts,
    configured: require('../config').mail.configured, nav: 'admin-emails' }));
});
router.post('/emails/retry', (req, res) => attempt(res, '/emails?status=failed', async () => {
  const n = await require('../services/mailer').retryFailed({ limit: 25 });
  await audit(null, req, 'email.retry', 'email_log', null, { sent: n });
  res.flash('success', 'admin.emails.retried', { n });
}));

// ---------------------------------------------------------------- analytics and reports
function reportFilters(q) {
  const d = analytics.defaultRange();
  let from = dateParam(q.from) || d.from, to = dateParam(q.to) || d.to;
  if (from > to) [from, to] = [to, from];
  // at most five years per query, to keep reports fast
  if (new Date(to) - new Date(from) > 5 * 366 * 86400e3) from = new Date(new Date(to).getTime() - 5 * 365 * 86400e3).toISOString().slice(0, 10);
  return { from, to, courseId: isUuid(q.course) ? q.course : null };
}
router.get('/analytics', async (req, res) => {
  const filters = reportFilters(req.query);
  const [overview, revenue, students, courseRows, courseList] = await Promise.all([
    analytics.overview(), analytics.revenue(filters), analytics.students(filters), analytics.courses(filters), courseOptions(),
  ]);
  res.page(...app('analytics', { title: res.locals.t('admin.analytics.title'), filters, overview, revenue, students, courseRows, courseList, reports: analytics.REPORTS, nav: 'admin-analytics' }));
});
router.get('/reports/:kind.csv', async (req, res) => {
  if (!analytics.REPORTS.includes(req.params.kind)) throw notFound();
  const filters = reportFilters(req.query);
  const body = await analytics.report(req.params.kind, filters);
  await audit(null, req, 'report.export', 'report', req.params.kind, { from: filters.from, to: filters.to, course: filters.courseId });
  res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="eagle-labs-${req.params.kind}-${filters.from}-to-${filters.to}.csv"` });
  res.send(body);
});

// ---------------------------------------------------------------- certificates

router.get('/certificates', async (req, res) => {
  const filters = { q: clean(req.query.q).slice(0, 80), courseId: isUuid(req.query.course) ? req.query.course : '', state: ['valid', 'revoked'].includes(req.query.state) ? req.query.state : '' };
  const page = pageNum(req.query.page);
  const [rows, courseList, cohortList] = await Promise.all([certificates.adminList({ ...filters, page }), courseOptions(),
    db.many(`select co.id, co.name, t.title from academy.cohorts co join academy.course_translations t on t.course_id = co.course_id and t.locale = 'en'
             where co.status <> 'cancelled' order by co.starts_on desc nulls last limit 100`)]);
  res.page(...app('certificates', { title: res.locals.t('admin.certificates.title'), rows: rows.slice(0, 30), hasNext: rows.length > 30, page, filters, courseList, cohortList, nav: 'admin-certificates' }));
});

router.get('/certificates/cohort/:cohortId', async (req, res) => {
  const cohort = await db.one(`select co.*, t.title as course_title from academy.cohorts co join academy.course_translations t on t.course_id = co.course_id and t.locale = 'en' where co.id = $1`, [req.params.cohortId]);
  if (!cohort) throw notFound();
  const [rows, rules] = await Promise.all([certificates.cohortReport(cohort.id), certificates.rules(cohort.course_id)]);
  res.page(...app('certificate-cohort', { title: cohort.name, cohort, rows, rules, nav: 'admin-certificates' }));
});

router.post('/certificates/issue/:eid', async (req, res) => {
  const e = await db.one(`select cohort_id from academy.enrollments where id = $1`, [req.params.eid]);
  if (!e) throw notFound();
  await attempt(res, `/certificates/cohort/${e.cohort_id}`, async () => {
    const c = await certificates.issue(req.user, req.params.eid);
    await audit(null, req, 'certificate.issue', 'certificate', c.id, { serial: c.serial, enrollment: req.params.eid });
    res.flash('success', 'admin.certificates.issued', { serial: c.serial });
  });
});

router.get('/certificates/rules/:courseId', async (req, res) => {
  const course = await db.one(`select c.id, t.title from academy.courses c join academy.course_translations t on t.course_id = c.id and t.locale = 'en' where c.id = $1`, [req.params.courseId]);
  if (!course) throw notFound();
  const r = await certificates.rules(course.id);
  res.page(...app('certificate-rules', { title: course.title, course, form: { values: r, errors: {} }, nav: 'admin-certificates' }));
});
router.post('/certificates/rules/:courseId', async (req, res) => {
  const course = await db.one(`select c.id, t.title from academy.courses c join academy.course_translations t on t.course_id = c.id and t.locale = 'en' where c.id = $1`, [req.params.courseId]);
  if (!course) throw notFound();
  const f = new Form(req.body);
  for (const k of ['min_lessons_pct', 'min_assignments_pct', 'min_exercises_pct', 'min_attendance_pct']) f.int(k, { required: true, min: 0, max: 100 });
  f.int('min_score_pct', { min: 0, max: 100 });
  f.bool('requires_approval');
  f.text('signatory_name', { max: 120 }); f.text('signatory_title', { max: 120 });
  if (!f.ok) return res.page(...app('certificate-rules', { title: course.title, course, form: f, nav: 'admin-certificates' }, 422));
  const before = await certificates.rules(course.id);
  await certificates.saveRules(req.user, course.id, f.values);
  await audit(null, req, 'certificate.rules', 'course', course.id, { from: before, to: f.values });
  res.flash('success', 'builder.saved');
  back(res, `/certificates/rules/${course.id}`);
});

router.get('/certificates/:cid', async (req, res) => {
  const c = await certificates.get(req.params.cid);
  res.page(...app('certificate', { title: c.serial, c, verifyUrl: certificates.verifyUrl(c), nav: 'admin-certificates' }));
});
router.post('/certificates/:cid/revoke', (req, res) => attempt(res, `/certificates/${req.params.cid}`, async () => {
  const f = new Form(req.body);
  const reason = f.text('reason', { required: true, min: 3, max: 1000, multiline: true });
  if (!f.ok) throw new AppError(400, 'certificates.reason_required');
  const c = await certificates.revoke(req.user, req.params.cid, reason);
  await audit(null, req, 'certificate.revoke', 'certificate', c.id, { serial: c.serial, reason });
  res.flash('success', 'admin.certificates.revoked');
}));
router.get('/certificates/:cid/certificate.pdf', async (req, res) => {
  const c = await certificates.get(req.params.cid);
  const pdf = await documents.certificatePdf(c, await settings.all(), certificates.verifyUrl(c));
  res.set({ 'Content-Type': 'application/pdf', 'Content-Disposition': `inline; filename="certificate-${c.serial}.pdf"` });
  res.send(pdf);
});

module.exports = router;
