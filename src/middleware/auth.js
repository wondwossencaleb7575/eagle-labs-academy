'use strict';
// Authentication and server-side authorisation. Roles always come from the database, never from the request.
const cookies = require('../lib/cookies');
const auth = require('../services/auth');
const { AppError } = require('../lib/errors');

async function loadUser(req, res, next) {
  req.user = null;
  const token = cookies.get(req, 'sid');
  if (token) {
    req.user = await auth.sessionUser(token);
    if (!req.user) cookies.clear(res, 'sid');
  }
  req.sessionToken = req.user ? token : null;
  res.locals.user = req.user;
  res.locals.hasRole = role => Boolean(req.user && req.user.roles.includes(role));
  next();
}

const hasRole = (user, role) => Boolean(user && user.roles.includes(role));

// Signed-out visitors are sent to the sign-in page and brought back afterwards.
function requireUser(req, res, next) {
  if (req.user) return next();
  if (req.method !== 'GET') return next(new AppError(401, 'errors.sign_in_required'));
  const back = req.originalUrl.slice(0, 300);
  return res.redirect(`${req.baseUrl.split('/').slice(0, 2).join('/') || '/en'}/login?next=${encodeURIComponent(back)}`);
}

function requireRole(...roles) {
  return (req, res, next) => requireUser(req, res, err => {
    if (err) return next(err);
    if (!roles.some(r => hasRole(req.user, r))) return next(new AppError(403, 'errors.forbidden'));
    next();
  });
}

// Only same-site relative paths are accepted as a "return to" target (prevents open redirects).
function safeNext(value, fallback) {
  const v = typeof value === 'string' ? value : '';
  return /^\/(en|am)(\/[^\s\\]*)?$/.test(v) && !v.startsWith('//') && !v.includes('/\\') ? v : fallback;
}

module.exports = { loadUser, requireUser, requireRole, hasRole, safeNext };
