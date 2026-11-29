#!/usr/bin/env node
'use strict';
// Receipt relay: run this on a computer IN ETHIOPIA (Telebirr receipt pages only answer Ethiopian networks).
// It asks the academy website for payment receipts waiting to be checked, opens each official receipt page and sends
// the page back. The website reads and compares the receipt; the relay never decides anything.
//
//   ACADEMY_URL=https://academy.example.com RECEIPT_RELAY_TOKEN=... node scripts/receipt-relay.js          (every minute)
//   ACADEMY_URL=... RECEIPT_RELAY_TOKEN=... node scripts/receipt-relay.js --once                         (one round)
//
// Safety: only outgoing HTTPS requests; no open ports, no bank or Telebirr login. It only ever fetches the official
// receipt hosts (transactioninfo.ethiotelecom.et, mb.cbe.com.et), even if the website asked for something else.
const { fetchOfficial, FetchProblem } = require('../src/services/receipt-check/common');

const BASE = String(process.env.ACADEMY_URL || '').replace(/\/+$/, '');
const TOKEN = process.env.RECEIPT_RELAY_TOKEN || '';
const INTERVAL = Math.max(15, Number(process.env.RELAY_INTERVAL_SEC) || 60) * 1000;
const log = (msg, extra = {}) => console.log(JSON.stringify({ at: new Date().toISOString(), msg, ...extra }));

async function api(path, init = {}) {
  const res = await fetch(`${BASE}${path}`, { ...init, headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json', ...(init.headers || {}) }, signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error(`academy answered HTTP ${res.status} for ${path}`);
  return res.json();
}

async function round() {
  const { checks } = await api('/api/relay/receipt-checks?limit=10');
  for (const c of checks) {
    let payload;
    if (!c.url) payload = { error: 'no automatic check for this reference' };
    else {
      try {
        const r = await fetchOfficial(c.url, { headers: c.headers || {} });
        payload = { status: r.status, body: r.body };
      } catch (err) {
        payload = err instanceof FetchProblem && err.kind === 'not_found'
          ? { status: 404, body: '<html><body>This request is not correct</body></html>' }
          : { error: err.message };
      }
    }
    try {
      const out = await api(`/api/relay/receipt-checks/${c.id}`, { method: 'POST', body: JSON.stringify(payload) });
      log('checked', { provider: c.provider, reference: c.reference, outcome: out.outcome });
    } catch (err) { log('could not report result', { id: c.id, error: err.message }); }
  }
  return checks.length;
}

async function main() {
  if (!/^https:\/\//.test(BASE) && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(BASE)) { console.error('Set ACADEMY_URL to the https address of the academy website.'); process.exit(3); }
  if (TOKEN.length < 32) { console.error('Set RECEIPT_RELAY_TOKEN (the same long random value as on the website).'); process.exit(3); }
  const once = process.argv.includes('--once');
  for (;;) {
    try { const n = await round(); if (n || once) log('round done', { checks: n }); } catch (err) { log('round failed', { error: err.message }); }
    if (once) return;
    await new Promise(r => setTimeout(r, INTERVAL));
  }
}

if (require.main === module) main();
module.exports = { round };
