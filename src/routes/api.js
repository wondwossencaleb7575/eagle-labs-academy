'use strict';
// Machine-to-machine endpoints. Mounted before cookies, sessions and CSRF: nothing here ever acts as a signed-in user.
// Each endpoint authenticates the caller itself (bearer token for the relay, provider signature for webhooks).
const express = require('express');
const payments = require('../services/payments');
const ratelimit = require('../services/ratelimit');
const receiptCheck = require('../services/receipt-check');
const { safeEqual } = require('../lib/crypto');
const { isUuid } = require('../lib/validate');

const router = express.Router();
router.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

// ---------------------------------------------------------------- receipt relay (runs on a computer in Ethiopia)
// GET  /api/relay/receipt-checks         -> { checks: [{ id, provider, reference, url, headers }] }  (claims them)
// POST /api/relay/receipt-checks/:id     <- { status, body } | { error }
// The server decides which official URL is fetched; the relay only fetches it and returns the raw answer, which the
// server parses and compares. Authenticated with "Authorization: Bearer <RECEIPT_RELAY_TOKEN>".
function relayAuth(req, res, next) {
  const token = process.env.RECEIPT_RELAY_TOKEN || '';
  const sent = String(req.headers.authorization || '');
  if (token.length < 32 || !safeEqual(sent, `Bearer ${token}`)) return res.status(401).json({ ok: false });
  ratelimit.hit('relay', 'relay').then(() => next(), () => res.status(429).json({ ok: false }));
}

router.get('/relay/receipt-checks', relayAuth, async (req, res) => {
  const limit = Math.min(20, Math.max(1, Number.parseInt(req.query.limit, 10) || 5));
  const rows = await payments.claimChecks(limit);
  const checks = rows.map(r => {
    if (r.provider === 'telebirr') {
      const id = receiptCheck.telebirr.normalizeReference(r.reference);
      return id ? { id: r.id, provider: r.provider, reference: id, url: receiptCheck.telebirr.receiptUrl(id), headers: {} } : null;
    }
    const ref = receiptCheck.cbe.normalizeReference(r.reference);
    return ref && ref.kind === 'receipt_id'
      ? { id: r.id, provider: r.provider, reference: ref.id, url: receiptCheck.cbe.apiUrl(ref.id), headers: receiptCheck.cbe.headers() } : { id: r.id, provider: r.provider, reference: r.reference, url: null };
  }).filter(Boolean);
  res.json({ ok: true, checks });
});

router.post('/relay/receipt-checks/:id', relayAuth, express.json({ limit: '1500kb' }), async (req, res) => {
  if (!isUuid(req.params.id)) return res.status(404).json({ ok: false });
  const b = req.body || {};
  try {
    const r = await payments.completeCheck(req.params.id, typeof b.error === 'string' ? { error: b.error } : { body: typeof b.body === 'string' ? b.body : '' });
    res.json({ ok: true, outcome: r.outcome });
  } catch (err) {
    if (err.status === 404) return res.status(404).json({ ok: false });
    throw err;
  }
});

// Payment provider webhooks are added by services/providers (see routes below).
router.use(require('./webhooks'));

router.use((req, res) => res.status(404).json({ ok: false }));
// eslint-disable-next-line no-unused-vars
router.use((err, req, res, next) => {
  if (err.type === 'entity.too.large' || err.type === 'entity.parse.failed') return res.status(400).json({ ok: false });
  console.error(JSON.stringify({ level: 'error', msg: 'api error', path: req.path, err: err.message }));
  res.status(500).json({ ok: false });
});

module.exports = router;
