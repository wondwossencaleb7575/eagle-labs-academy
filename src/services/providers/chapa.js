'use strict';
// Chapa (https://developer.chapa.co): online checkout for ETB/USD.
//
// Implemented from Chapa's documentation (read 29 Nov 2026):
//   * Initialize: POST https://api.chapa.co/v1/transaction/initialize, "Authorization: Bearer <secret key>", JSON with
//     amount, currency, email, first_name, last_name, tx_ref, callback_url, return_url -> data.checkout_url
//   * Verify:     GET  https://api.chapa.co/v1/transaction/verify/<tx_ref> -> data.status (success|failed|pending),
//     data.amount, data.currency, data.tx_ref, data.mode, data.reference
//   * callback_url receives a GET with trx_ref, ref_id, status; webhooks are POSTed with x-chapa-signature
//     (HMAC-SHA256 of the payload with the webhook secret) and/or chapa-signature (HMAC-SHA256 of the secret itself),
//     and are retried for up to 72 hours.
// Chapa's own guidance: never rely on the redirect, the callback or the webhook alone; always verify with the API before
// giving value. That is exactly what finalize() does, and it is idempotent.
//
// Configuration (environment, server only): CHAPA_SECRET_KEY, CHAPA_WEBHOOK_SECRET. Test keys contain "_TEST".
// NOT tested against Chapa's live service from this project: needs a merchant account (test keys are enough to try it).
const crypto = require('crypto');
const { toCents } = require('../receipt-check/common');

// CHAPA_API_BASE exists only so the automated tests can point at a local fake Chapa; production leaves it unset.
const api = () => (process.env.CHAPA_API_BASE || 'https://api.chapa.co/v1').replace(/\/+$/, '');
const env = process.env;
const configured = () => Boolean(env.CHAPA_SECRET_KEY);
const isTestKey = () => /_TEST/i.test(env.CHAPA_SECRET_KEY || '');

class ChapaError extends Error {
  constructor(message, { status = 0, retryable = false } = {}) { super(message); this.status = status; this.retryable = retryable; }
}

// Our own unique reference (Chapa: "a unique reference given to each transaction").
const newTxRef = () => `EL-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(6).toString('hex').toUpperCase()}`;

async function call(method, path, body, { fetchImpl = globalThis.fetch, timeoutMs = 15000 } = {}) {
  if (!configured()) throw new ChapaError('Chapa is not configured');
  let res;
  try {
    res = await fetchImpl(`${api()}${path}`, {
      method, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs),
      headers: { Authorization: `Bearer ${env.CHAPA_SECRET_KEY}`, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch (err) {
    throw new ChapaError(`Chapa could not be reached (${err.name === 'TimeoutError' ? 'timeout' : err.cause?.code || err.message})`, { retryable: true });
  }
  let json = null;
  try { json = await res.json(); } catch { json = null; }
  return { httpStatus: res.status, json };
}

// Returns the checkout URL. Only https://*.chapa.co addresses are accepted, so a broken or spoofed answer can never
// send a student somewhere else.
async function initialize({ txRef, amount, currency, email, firstName, lastName, callbackUrl, returnUrl, title }, opts) {
  const { httpStatus, json } = await call('POST', '/transaction/initialize', {
    amount: String(amount), currency, email, first_name: firstName, last_name: lastName, tx_ref: txRef,
    callback_url: callbackUrl, return_url: returnUrl,
    customization: { title: String(title || '').slice(0, 50) || undefined },
  }, opts);
  const url = json && json.status === 'success' && json.data && json.data.checkout_url;
  if (httpStatus !== 200 || !url) throw new ChapaError(`Chapa refused the checkout: ${(json && json.message) || `HTTP ${httpStatus}`}`, { status: httpStatus });
  let u;
  try { u = new URL(url); } catch { throw new ChapaError('Chapa returned an invalid checkout link'); }
  if (u.protocol !== 'https:' || !(u.hostname === 'chapa.co' || u.hostname.endsWith('.chapa.co'))) throw new ChapaError('Chapa returned an unexpected checkout host');
  return u.href;
}

// Server-side verification. Returns { state: 'success' | 'failed' | 'pending' | 'not_found', data, problems[] }.
// "success" is returned only when Chapa says success AND tx_ref, currency, amount and mode all match what we expect.
async function verify(txRef, expected, opts) {
  const { httpStatus, json } = await call('GET', `/transaction/verify/${encodeURIComponent(txRef)}`, null, opts);
  if (httpStatus === 401) throw new ChapaError('Chapa rejected our credentials while verifying', { status: 401 });
  if (httpStatus >= 500) throw new ChapaError(`Chapa verification failed (HTTP ${httpStatus})`, { status: httpStatus, retryable: true });
  const d = json && json.data;
  if (httpStatus === 404 || !d || typeof d !== 'object') return { state: /not paid/i.test((json && json.message) || '') ? 'pending' : 'not_found', data: null, problems: [] };
  const problems = [];
  if (String(d.tx_ref) !== txRef) problems.push(`tx_ref ${d.tx_ref} != ${txRef}`);
  if (String(d.currency || '').toUpperCase() !== expected.currency) problems.push(`currency ${d.currency} != ${expected.currency}`);
  if (toCents(d.amount) !== toCents(String(expected.amount))) problems.push(`amount ${d.amount} != ${expected.amount}`);
  const mode = String(d.mode || '').toLowerCase();
  if (mode && mode !== (isTestKey() ? 'test' : 'live')) problems.push(`mode ${mode} with ${isTestKey() ? 'test' : 'live'} keys`);
  const status = String(d.status || '').toLowerCase();
  if (status === 'success' && !problems.length) return { state: 'success', data: d, problems };
  if (status === 'success') return { state: 'mismatch', data: d, problems };
  return { state: ['failed', 'cancelled', 'reversed'].includes(status) ? 'failed' : 'pending', data: d, problems };
}

// Webhook authenticity, as documented: x-chapa-signature = HMAC-SHA256(payload) or chapa-signature = HMAC-SHA256(secret),
// both keyed with the webhook secret. Either one valid is sufficient. The payload is checked over the raw bytes and, as
// in Chapa's example code, over JSON.stringify of the parsed body.
function signatureValid(rawBody, headers) {
  const secret = env.CHAPA_WEBHOOK_SECRET;
  if (!secret) return false;
  const h = v => crypto.createHmac('sha256', secret).update(v).digest('hex');
  const eq = (a, b) => typeof a === 'string' && a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
  const x = headers['x-chapa-signature'], c = headers['chapa-signature'];
  const candidates = [h(rawBody)];
  try { candidates.push(h(JSON.stringify(JSON.parse(rawBody.toString('utf8'))))); } catch { /* not JSON */ }
  if (x && candidates.some(v => eq(String(x), v))) return true;
  if (c && eq(String(c), h(secret))) return true;
  return false;
}

module.exports = { configured, isTestKey, newTxRef, initialize, verify, signatureValid, ChapaError };
