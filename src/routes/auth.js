'use strict';
const express = require('express');
const config = require('../config');
const db = require('../db');
const auth = require('../services/auth');
const mailer = require('../services/mailer');
const ratelimit = require('../services/ratelimit');
const { audit } = require('../services/audit');
const cookies = require('../lib/cookies');
const { Form, clean } = require('../lib/validate');
const { ipHash, sha256 } = require('../lib/crypto');
const { AppError } = require('../lib/errors');
const { requireUser, safeNext } = require('../middleware/auth');
const { noStore } = require('../middleware/security');
const { translate } = require('../i18n');

const router = express.Router();
router.use(['/login', '/register', '/forgot-password', '/reset-password', '/verify-email'], noStore);

const startSession = async (res, userId) => {
  const token = await auth.createSession(userId);
  cookies.set(res, 'sid', token, { maxAge: config.sessionDays * 24 * 3600 });
};

async function sendVerification(user, lang) {
  const token = await auth.issueToken(user.id, 'verify_email');
  const link = `${config.appUrl}/${lang}/verify-email?token=${encodeURIComponent(token)}`;
  return mailer.send({
    to: user.email,
    subject: translate(lang, 'emails.verify.subject'),
    text: translate(lang, 'emails.verify.body', { name: user.full_name, link }),
    category: 'security', template: 'verify_email', userId: user.id, lang,
  });
}

// ---------------------------------------------------------------- sign in
router.get('/login', (req, res) => {
  const next = safeNext(req.query.next, res.locals.href('/dashboard'));
  if (req.user) return res.redirect(next);
  res.page('pages/auth/login', { title: res.locals.t('auth.login.title'), form: { values: {}, errors: {} }, next }, { layout: 'layouts/auth' });
});

router.post('/login', async (req, res) => {
  const next = safeNext(req.body.next, res.locals.href('/dashboard'));
  const f = new Form(req.body);
  const email = f.email('email');
  const password = typeof req.body.password === 'string' ? req.body.password.slice(0, 200) : '';
  if (!password) f.fail('password', 'validation.required');
  const render = (status, error) => res.page('pages/auth/login',
    { title: res.locals.t('auth.login.title'), form: f, error, next }, { status, layout: 'layouts/auth' });
  if (!f.ok) return render(422);
  try {
    await ratelimit.hit('login_ip', ipHash(req.ip) || 'unknown');
    await ratelimit.hit('login_email', sha256(email));
  } catch (err) {
    if (err instanceof AppError && err.status === 429) return render(429, 'auth.too_many_attempts');
    throw err;
  }
  const result = await auth.authenticate(email, password);
  if (result.error) return render(401, result.error);
  // A fresh session id on every sign-in (prevents session fixation).
  await auth.destroySession(cookies.get(req, 'sid'));
  await startSession(res, result.user.id);
  res.redirect(303, next);
});

router.post('/logout', async (req, res) => {
  await auth.destroySession(cookies.get(req, 'sid'));
  cookies.clear(res, 'sid');
  res.flash('info', 'auth.logged_out');
  res.redirect(303, res.locals.href('/'));
});

// ---------------------------------------------------------------- registration (students only)
router.get('/register', (req, res) => {
  const next = safeNext(req.query.next, res.locals.href('/dashboard'));
  if (req.user) return res.redirect(next);
  res.page('pages/auth/register', { title: res.locals.t('auth.register.title'), form: { values: {}, errors: {} }, next }, { layout: 'layouts/auth' });
});

router.post('/register', async (req, res) => {
  const next = safeNext(req.body.next, res.locals.href('/dashboard'));
  const f = new Form(req.body);
  f.text('full_name', { required: true, min: 2, max: 120 });
  f.email('email');
  f.phone('phone');
  f.password('password', { confirmField: 'password_confirm' });
  if (!f.bool('accept_terms')) f.fail('accept_terms', 'validation.accept_terms');
  // Note: any "role" or similar field in the request is ignored. Registration always creates a student.
  const render = (status, error) => res.page('pages/auth/register',
    { title: res.locals.t('auth.register.title'), form: f, error, next }, { status, layout: 'layouts/auth' });
  if (!f.ok) return render(422);
  try {
    await ratelimit.hit('register_ip', ipHash(req.ip) || 'unknown');
  } catch (err) {
    if (err instanceof AppError && err.status === 429) return render(429, 'errors.too_many');
    throw err;
  }
  let user;
  try {
    user = await auth.registerStudent({ fullName: f.values.full_name, email: f.values.email, phone: f.values.phone, password: f.values.password, locale: req.lang });
  } catch (err) {
    if (err instanceof AppError && err.status === 409) { f.fail('email', 'auth.email_taken'); return render(409); }
    throw err;
  }
  await audit(null, { user, ip: req.ip }, 'user.register', 'user', user.id);
  await startSession(res, user.id);
  const sent = await sendVerification(user, req.lang);
  res.flash(sent ? 'success' : 'info', sent ? 'auth.register.welcome_verify' : 'auth.register.welcome');
  res.redirect(303, next);
});

// ---------------------------------------------------------------- email verification
router.get('/verify-email', async (req, res) => {
  const userId = await auth.verifyEmail(clean(req.query.token));
  if (userId) {
    // Welcome email, once per account (dedupe key), in the student's language.
    const u = await db.one(`select id, email, full_name, locale from academy.users where id = $1`, [userId]);
    await mailer.send({ to: u.email, subject: translate(u.locale, 'emails.welcome.subject'), userId: u.id, lang: u.locale,
      text: translate(u.locale, 'emails.welcome.body', { name: u.full_name, link: `${config.appUrl}/${u.locale}/courses` }),
      category: 'account', template: 'welcome', dedupeKey: `welcome:${u.id}` });
  }
  res.flash(userId ? 'success' : 'error', userId ? 'auth.verify.done' : 'auth.verify.invalid');
  res.redirect(303, res.locals.href(req.user ? '/dashboard' : '/login'));
});

router.post('/verify-email/resend', requireUser, async (req, res) => {
  if (req.user.email_verified_at) { res.flash('info', 'auth.verify.already'); return res.redirect(303, res.locals.href('/dashboard')); }
  await ratelimit.hit('verify_resend', req.user.id);
  const sent = await sendVerification(req.user, req.lang);
  res.flash(sent ? 'success' : 'error', sent ? 'auth.verify.resent' : 'auth.verify.send_failed');
  res.redirect(303, res.locals.href('/dashboard'));
});

// ---------------------------------------------------------------- password reset
router.get('/forgot-password', (req, res) => {
  res.page('pages/auth/forgot', { title: res.locals.t('auth.forgot.title'), form: { values: {}, errors: {} }, mailConfigured: config.mail.configured }, { layout: 'layouts/auth' });
});

router.post('/forgot-password', async (req, res) => {
  const f = new Form(req.body);
  f.email('email');
  const render = (status, error) => res.page('pages/auth/forgot',
    { title: res.locals.t('auth.forgot.title'), form: f, error, mailConfigured: config.mail.configured }, { status, layout: 'layouts/auth' });
  if (!f.ok) return render(422);
  try {
    await ratelimit.hit('forgot_ip', ipHash(req.ip) || 'unknown');
    await ratelimit.hit('forgot_email', sha256(f.values.email));
  } catch (err) {
    if (err instanceof AppError && err.status === 429) return render(429, 'errors.too_many');
    throw err;
  }
  // The answer is the same whether or not the address has an account, so this form cannot be used to discover accounts.
  const user = await db.one(`select id, email, full_name, locale, status from academy.users where email = $1`, [f.values.email]);
  if (user && user.status === 'active') {
    const token = await auth.issueToken(user.id, 'reset_password');
    const link = `${config.appUrl}/${req.lang}/reset-password?token=${encodeURIComponent(token)}`;
    await mailer.send({ to: user.email, subject: translate(req.lang, 'emails.reset.subject'), text: translate(req.lang, 'emails.reset.body', { name: user.full_name, link }),
      category: 'security', template: 'password_reset', userId: user.id, lang: req.lang });
  }
  res.flash('info', 'auth.forgot.sent');
  res.redirect(303, res.locals.href('/login'));
});

router.get('/reset-password', async (req, res) => {
  const token = clean(req.query.token);
  const valid = await auth.peekToken(token, 'reset_password');
  res.page('pages/auth/reset', { title: res.locals.t('auth.reset.title'), token, valid, form: { values: {}, errors: {} } }, { layout: 'layouts/auth', status: valid ? 200 : 410 });
});

router.post('/reset-password', async (req, res) => {
  const token = clean(req.body.token);
  const f = new Form(req.body);
  f.password('password', { confirmField: 'password_confirm' });
  if (!f.ok) return res.page('pages/auth/reset', { title: res.locals.t('auth.reset.title'), token, valid: true, form: f }, { layout: 'layouts/auth', status: 422 });
  const userId = await auth.resetPassword(token, f.values.password);
  if (!userId) return res.page('pages/auth/reset', { title: res.locals.t('auth.reset.title'), token, valid: false, form: f }, { layout: 'layouts/auth', status: 410 });
  await audit(null, { user: { id: userId }, ip: req.ip }, 'user.password_reset', 'user', userId);
  cookies.clear(res, 'sid');
  res.flash('success', 'auth.reset.done');
  res.redirect(303, res.locals.href('/login'));
});

module.exports = router;
