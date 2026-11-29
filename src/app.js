'use strict';
const path = require('path');
const express = require('express');
const ejs = require('ejs');
const config = require('./config');
const db = require('./db');
const security = require('./middleware/security');
const flash = require('./middleware/flash');
const { loadUser } = require('./middleware/auth');
const { LOCALES, helpers, preferredLocale, translate } = require('./i18n');
const { AppError } = require('./lib/errors');
const routes = require('./routes');
const authService = require('./services/auth');
const ratelimit = require('./services/ratelimit');
const { safeEqual } = require('./lib/crypto');

const VIEWS = path.join(__dirname, '..', 'views');
const PUBLIC = path.join(__dirname, '..', 'public');

const log = (level, msg, extra = {}) => console[level === 'error' ? 'error' : 'log'](JSON.stringify({ level, msg, ...extra }));

// res.page(view, data, { status, layout }) renders a page inside a layout.
// It never rejects: a rendering error is passed to the error handler (which shows the error page), so one broken
// template can never crash the process with an unhandled promise rejection. If the error page itself fails to
// render, a plain-text answer is sent instead (`raw: true` is used by the error handler for that).
function renderer(req, res) {
  return async (view, data = {}, { status = 200, layout = 'layouts/site', raw = false } = {}) => {
    try {
      const locals = { ...res.locals, ...data };
      const opts = { cache: config.isProd, root: VIEWS, views: [VIEWS] };
      const body = await ejs.renderFile(path.join(VIEWS, `${view}.ejs`), locals, opts);
      const html = layout ? await ejs.renderFile(path.join(VIEWS, `${layout}.ejs`), { ...locals, body }, opts) : body;
      res.status(status).type('html').send(html);
    } catch (err) {
      if (raw) throw err;
      if (res.headersSent) return;
      if (typeof req.next === 'function') req.next(err);
      else res.status(500).type('text').send('Server error');
    }
  };
}

function localeContext(lang) {
  return async (req, res, next) => {
    req.lang = lang;
    Object.assign(res.locals, helpers(lang));
    res.locals.lang = lang;
    res.locals.otherLang = lang === 'en' ? 'am' : 'en';
    res.locals.href = p => `/${lang}${p === '/' ? '' : p}`;
    // Same page in the other language (keeps the query string, e.g. catalog filters).
    res.locals.pathNoLang = req.originalUrl.replace(/^\/(en|am)(?=\/|\?|$)/, '') || '/';
    res.locals.currentPath = req.path;
    res.locals.icon = (name, cls = '') => `<svg class="icon ${cls}" aria-hidden="true" focusable="false"><use href="#i-${String(name).replace(/[^a-z_-]/g, '')}"/></svg>`;
    const TONES = { submitted: 'blue', info_requested: 'warn', approved: 'ok', active: 'ok', completed: 'muted', rejected: 'bad', withdrawn: 'muted', cancelled: 'bad',
      published: 'ok', draft: 'muted', archived: 'bad', planned: 'blue', open: 'ok', closed: 'muted', suspended: 'bad', new: 'blue', read: 'muted',
      pending: 'warn', under_review: 'blue', refunded: 'muted', valid: 'ok', revoked: 'bad', sent: 'ok', failed: 'bad', queued: 'blue', skipped: 'muted',
      verified: 'ok', mismatch: 'bad', duplicate: 'bad', incomplete: 'warn', manual: 'warn', unreadable: 'warn', unreachable: 'warn', not_found: 'bad', eligible: 'ok', not_eligible: 'muted' };
    res.locals.badge = (status, label) => `<span class="badge badge--${TONES[status] || 'muted'}">${String(label).replace(/[&<>"]/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]))}</span>`;
    res.locals.initials = name => String(name || '?').trim().split(/\s+/).slice(0, 2).map(w => w[0]).join('').toUpperCase();
    res.locals.config = { contactEmail: config.contactEmail, requireEmailVerification: config.requireEmailVerification };
    // The public contact address can be changed by administrators (Settings > Academy); cached for 30 seconds.
    try { res.locals.config.contactEmail = (await require('./services/settings').get('contact.email')) || config.contactEmail; } catch { /* keep the default */ }
    if ((req.cookies || {}).lang !== lang) res.append('Set-Cookie', `lang=${lang}; Path=/; Max-Age=31536000; SameSite=Lax${config.isProd ? '; Secure' : ''}`);
    res.page = renderer(req, res);
    res.locals.unread = 0;
    if (req.user) {
      try { res.locals.unread = await require('./services/notifications').unreadCount(req.user.id); } catch { res.locals.unread = 0; }
    }
    next();
  };
}

function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', config.trustProxy);
  app.set('query parser', 'simple');

  app.use(security.headers);
  app.use(express.static(PUBLIC, { index: false, maxAge: config.isProd ? '7d' : 0, fallthrough: true }));

  // Health check for uptime monitors: proves the app and the database answer. Reveals nothing else.
  app.get('/api/health', async (req, res) => {
    try { await db.one('select 1 as ok'); res.set('Cache-Control', 'no-store').json({ ok: true }); }
    catch { res.status(503).json({ ok: false }); }
  });
  // Daily housekeeping, called by Vercel Cron with "Authorization: Bearer <CRON_SECRET>".
  app.get('/api/cron/cleanup', async (req, res) => {
    const auth = String(req.headers.authorization || '');
    if (!config.cronSecret || !safeEqual(auth, `Bearer ${config.cronSecret}`)) return res.status(401).json({ ok: false });
    await authService.cleanup();
    await ratelimit.cleanup();
    const reminders = await require('./services/reminders').sendDeadlineReminders();
    const paymentReminders = await require('./services/payments').sendPaymentReminders();
    await require('./services/providers').expireStale();
    const classReminders = await require('./services/reminders').sendClassReminders();
    const emailRetries = await require('./services/mailer').retryFailed();
    res.set('Cache-Control', 'no-store').json({ ok: true, reminders, paymentReminders, classReminders, emailRetries });
  });
  // Machine-to-machine endpoints (receipt relay, payment webhooks): no cookies, no sessions, their own authentication.
  app.use('/api', require('./routes/api'));

  app.use(security.parseCookies);
  app.use(express.urlencoded({ extended: false, limit: '256kb', parameterLimit: 1000 }));
  app.use(require('./lib/multipart').parseMultipart);
  app.use(flash);
  app.use(security.csrf);
  app.use(loadUser);

  app.get('/', (req, res) => res.redirect(302, `/${preferredLocale(req)}`));
  for (const lang of LOCALES) app.use(`/${lang}`, localeContext(lang), routes);

  // Anything else: a localized 404 page.
  app.use((req, res, next) => next(new AppError(404, 'errors.not_found')));

  // eslint-disable-next-line no-unused-vars
  app.use(async (err, req, res, next) => {
    const lang = req.lang || preferredLocale(req);
    if (!res.page) { Object.assign(res.locals, helpers(lang)); await localeContext(lang)(req, res, () => {}); }
    let status = 500, key = 'errors.server', vars = {};
    if (err instanceof AppError) ({ status, key, vars } = err);
    else if (err.type === 'entity.too.large') { status = 413; key = 'errors.too_large'; }
    else if (err.type === 'entity.parse.failed' || err.status === 400) { status = 400; key = 'errors.bad_request'; }
    else if (['22P02', '22007', '22008', '23514'].includes(err.code)) { status = 400; key = 'errors.bad_request'; }
    else if (/ECONNREFUSED|ETIMEDOUT|ENOTFOUND|timeout|too many clients|Connection terminated/i.test(`${err.code} ${err.message}`)) {
      status = 503; key = 'errors.unavailable';
      log('error', 'database unavailable', { code: err.code || null, path: req.path });
    } else {
      log('error', 'unhandled error', { path: req.path, method: req.method, err: err.message, stack: String(err.stack || '').split('\n').slice(1, 4).join(' | ') });
    }
    if (status === 401 && req.method === 'GET') return res.redirect(`/${lang}/login`);
    if (status === 401) key = 'errors.sign_in_required';
    if (res.headersSent) return;
    try {
      await res.page('pages/error', { status, message: translate(lang, key, vars), title: translate(lang, `errors.title_${status}`) }, { status, raw: true });
    } catch (renderErr) {
      log('error', 'error page failed', { err: renderErr.message });
      res.status(status).type('text').send(translate(lang, key, vars));
    }
  });

  return app;
}

module.exports = { createApp };
