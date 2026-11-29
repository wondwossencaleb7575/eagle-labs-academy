'use strict';
// Student certificates and the PUBLIC verification page.
const express = require('express');
const certificates = require('../services/certificates');
const settings = require('../services/settings');
const documents = require('../services/documents');
const ratelimit = require('../services/ratelimit');
const { audit } = require('../services/audit');
const { isUuid, clean } = require('../lib/validate');
const { AppError, notFound } = require('../lib/errors');
const { requireUser } = require('../middleware/auth');
const { noStore } = require('../middleware/security');

const router = express.Router();
router.use('/certificates', noStore, requireUser);
router.param('cid', (req, res, next, id) => (isUuid(id) ? next() : next(notFound())));
const page = (res, view, data) => res.page(`pages/student/${view}`, data, { layout: 'layouts/app' });

router.get('/certificates', async (req, res) => {
  page(res, 'certificates', { title: res.locals.t('certificates.title'), rows: await certificates.forUser(req.user.id), nav: 'certificates' });
});

// Students claim their own certificate when the course does not require staff approval.
router.post('/certificates/claim/:id', async (req, res) => {
  if (!isUuid(req.params.id)) throw notFound();
  try {
    const c = await certificates.issue(req.user, req.params.id, { asStudent: true });
    await audit(null, req, 'certificate.issue', 'certificate', c.id, { serial: c.serial, by: 'student' });
    res.flash('success', 'certificates.issued_ok');
    return res.redirect(303, res.locals.href(`/certificates/${c.id}`));
  } catch (err) {
    if (!(err instanceof AppError) || err.status === 404) throw err;
    res.flash('error', err.key);
    return res.redirect(303, res.locals.href('/certificates'));
  }
});

router.get('/certificates/:cid', async (req, res) => {
  const c = await certificates.get(req.params.cid, { userId: req.user.id });
  page(res, 'certificate', { title: c.course_title, c, verifyUrl: certificates.verifyUrl(c), nav: 'certificates' });
});

router.get('/certificates/:cid/certificate.pdf', async (req, res) => {
  const c = await certificates.get(req.params.cid, { userId: req.user.id });
  const pdf = await documents.certificatePdf(c, await settings.all(), certificates.verifyUrl(c));
  res.set({ 'Content-Type': 'application/pdf', 'Content-Disposition': `inline; filename="certificate-${c.serial}.pdf"` });
  res.send(pdf);
});

// ---------------------------------------------------------------- public verification (no sign-in)
async function verifyPage(req, res, input) {
  let result = null, searched = false;
  if (input) {
    searched = true;
    await ratelimit.hit('cert_verify_ip', req.ip || 'unknown');
    result = await certificates.lookup(input);
  }
  res.set('Cache-Control', 'no-store');
  res.set('X-Robots-Tag', 'noindex');
  res.page('pages/verify', { title: res.locals.t('certificates.verify_title'), input: input || '', result, searched });
}
router.get('/verify', (req, res) => verifyPage(req, res, clean(req.query.id).slice(0, 80)));
router.get('/verify/:code', (req, res) => verifyPage(req, res, clean(req.params.code).slice(0, 80)));

module.exports = router;
