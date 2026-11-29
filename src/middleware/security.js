'use strict';
const config = require('../config');
const cookies = require('../lib/cookies');
const { randomToken, safeEqual } = require('../lib/crypto');
const { AppError } = require('../lib/errors');

const { FRAME_HOSTS } = require('../lib/markdown');

// Strict Content Security Policy: no inline scripts, no third-party scripts. Only four video/document hosts may be
// embedded in frames (lesson videos and slides), and the site itself can never be framed.
// Styles: our stylesheet, plus <style> elements carrying this response's nonce (the code editor injects its own styles
// that way). Inline style attributes and scripts stay forbidden.
const cspFor = nonce => [
  "default-src 'self'",
  "script-src 'self'",
  `style-src 'self' 'nonce-${nonce}'`,
  "img-src 'self' data: https:",
  "font-src 'self'",
  "connect-src 'self'",
  "media-src 'self'",
  "worker-src 'self'",
  `frame-src ${FRAME_HOSTS.join(' ')}`,
  "form-action 'self'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "object-src 'none'",
].join('; ');
const CSP = cspFor('none-static'); // for documentation/tests; real responses get a fresh nonce

// The Python runtime (a Web Worker) is the only code allowed to compile WebAssembly. It may load its own files from
// this site and nothing else; it removes its network functions before running any student code (public/js/py-worker.mjs).
const WORKER_CSP = "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'";
const isWorkerAsset = p => p === '/js/py-worker.mjs' || p.startsWith('/pyodide/');

function headers(req, res, next) {
  const nonce = randomToken(16);
  res.locals.cspNonce = nonce;
  res.set({
    'Content-Security-Policy': isWorkerAsset(req.path) ? WORKER_CSP : cspFor(nonce),
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Resource-Policy': 'same-origin',
  });
  if (config.isProd) res.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  next();
}

function parseCookies(req, res, next) { req.cookies = cookies.parse(req.headers.cookie); next(); }

// CSRF protection (double-submit token + origin check). Every form carries the token from the csrf cookie in a hidden
// field; a cross-site page can neither read that cookie nor make the browser send a matching field.
function csrf(req, res, next) {
  let token = cookies.get(req, 'csrf');
  if (!token || !/^[A-Za-z0-9_-]{32,64}$/.test(token)) {
    token = randomToken(24);
    cookies.set(res, 'csrf', token, { maxAge: 60 * 60 * 24 * 30 });
  }
  res.locals.csrfToken = token;
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();

  const origin = req.headers.origin;
  if (origin && origin !== 'null') {
    let host = null;
    try { host = new URL(origin).host; } catch { host = null; }
    if (host !== req.headers.host) return next(new AppError(403, 'errors.csrf'));
  } else if (req.headers['sec-fetch-site'] && !['same-origin', 'none'].includes(req.headers['sec-fetch-site'])) {
    return next(new AppError(403, 'errors.csrf'));
  }
  const sent = (req.body && req.body._csrf) || req.headers['x-csrf-token'];
  if (!sent || !safeEqual(sent, token)) return next(new AppError(403, 'errors.csrf'));
  next();
}

// Pages that show personal data must never be stored by shared caches or the browser's back-forward cache on a shared PC.
function noStore(req, res, next) { res.set('Cache-Control', 'no-store'); next(); }

module.exports = { headers, parseCookies, csrf, noStore, CSP, WORKER_CSP };
