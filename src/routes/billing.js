'use strict';
// Student payments: report a payment for an approved application, see payment history, download receipts.
// A student only ever sees their own payments (anything else is a 404).
const express = require('express');
const payments = require('../services/payments');
const settings = require('../services/settings');
const storage = require('../services/storage');
const documents = require('../services/documents');
const ratelimit = require('../services/ratelimit');
const { audit } = require('../services/audit');
const { multipart } = require('../lib/multipart');
const { isUuid, clean } = require('../lib/validate');
const { AppError, notFound } = require('../lib/errors');
const { requireUser } = require('../middleware/auth');
const { noStore } = require('../middleware/security');

const router = express.Router();
router.use(['/payments', '/applications/:id/pay'], noStore, requireUser);
router.param('pid', (req, res, next, id) => (isUuid(id) ? next() : next(notFound())));

router.post('/applications/:id/pay', multipart({ maxFiles: 1 }), async (req, res) => {
  if (!isUuid(req.params.id)) throw notFound();
  const back = res.locals.href(`/applications/${req.params.id}#pay`);
  try {
    await ratelimit.hit('payment_submit', req.user.id);
    const methodId = clean(req.body.method_id);
    if (!isUuid(methodId)) throw new AppError(400, 'payments.choose_method');
    const file = (req.files || []).find(f => f.field === 'evidence') || null;
    const p = await payments.submit(req.user, req.params.id, { methodId, reference: req.body.reference, file });
    await audit(null, req, 'payment.submit', 'payment', p.id, { enrollment: req.params.id, amount: p.amount, currency: p.currency, method: p.method });
    res.flash('success', 'payments.submitted_ok');
  } catch (err) {
    if (!(err instanceof AppError) || err.status === 404 || err.status >= 500 && err.status !== 503) throw err;
    res.flash('error', err.key, err.vars);
  }
  res.redirect(303, back);
});

router.get('/payments', async (req, res) => {
  res.page('pages/student/payments', { title: res.locals.t('payments.history'), rows: await payments.listForUser(req.user.id), nav: 'payments' }, { layout: 'layouts/app' });
});

router.get('/payments/:pid', async (req, res) => {
  const p = await payments.get(req.params.pid, { userId: req.user.id });
  // Students see their own status history and refunds, but not staff notes or automatic check details.
  delete p.admin_note; delete p.check_result; delete p.checks;
  res.page('pages/student/payment', { title: res.locals.t('payments.detail'), p, nav: 'payments' }, { layout: 'layouts/app' });
});

router.post('/payments/:pid/cancel', async (req, res) => {
  try {
    const p = await payments.cancelOwn(req.user, req.params.pid);
    await audit(null, req, 'payment.cancel_own', 'payment', p.id);
    res.flash('success', 'payments.cancelled_ok');
  } catch (err) {
    if (!(err instanceof AppError) || err.status === 404) throw err;
    res.flash('error', err.key);
  }
  res.redirect(303, res.locals.href(`/payments/${req.params.pid}`));
});

router.get('/payments/:pid/receipt.pdf', async (req, res) => {
  const p = await payments.get(req.params.pid, { userId: req.user.id });
  if (!p.receipt_number) throw notFound(); // receipts exist only for verified payments
  const pdf = await documents.receiptPdf(p, await settings.all(), payments.money);
  res.set({ 'Content-Type': 'application/pdf', 'Content-Disposition': `inline; filename="receipt-${p.receipt_number}.pdf"` });
  res.send(pdf);
});

router.get('/payments/:pid/evidence', async (req, res) => {
  const p = await payments.evidenceFor(req.params.pid, { userId: req.user.id });
  await storage.send(res, p.evidence_key, { mime: p.evidence_mime, name: p.evidence_name, inline: true });
});

module.exports = router;
