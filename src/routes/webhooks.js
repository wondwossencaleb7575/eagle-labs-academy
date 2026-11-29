'use strict';
// Payment provider callbacks. Never trusted on their own: every one only triggers a server-side verification with the
// provider's API (services/providers). Mounted under /api, before cookies and CSRF.
const express = require('express');
const providers = require('../services/providers');
const ratelimit = require('../services/ratelimit');

const router = express.Router();
const limit = (req, res, next) => ratelimit.hit('webhook_ip', req.ip || 'unknown').then(() => next(), () => res.status(429).json({ ok: false }));

// Chapa webhook: raw body is needed for the signature check.
router.post('/webhooks/chapa', limit, express.raw({ type: () => true, limit: '64kb' }), async (req, res) => {
  const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from('');
  const r = await providers.handleChapaWebhook(raw, req.headers);
  res.status(r.status).json({ ok: r.status === 200 });
});

// Chapa callback_url (GET with trx_ref, ref_id, status): only a hint to verify now.
router.get('/webhooks/chapa/callback', limit, async (req, res) => {
  const txRef = String(req.query.trx_ref || req.query.tx_ref || '');
  if (/^[A-Za-z0-9._-]{8,64}$/.test(txRef)) {
    try { await providers.finalize(txRef); } catch (err) { if (err.status !== 404) console.error(JSON.stringify({ level: 'error', msg: 'chapa callback verify failed', err: err.message })); }
  }
  res.json({ ok: true });
});

module.exports = router;
