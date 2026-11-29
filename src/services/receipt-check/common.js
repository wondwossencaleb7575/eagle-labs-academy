'use strict';
// Shared helpers for reading official payment receipts (Telebirr, CBE) and comparing them with what we expect.
//
// Money is always handled as integer cents (never floating point). Receipts are fetched only from a fixed list of
// official hosts, with a timeout, a size cap and no redirects, so a student-supplied reference can never make the
// server request anything else.

// ---------------------------------------------------------------- money
// "1,250.00", "1250.5", "1250", 1250, 1250.5 -> 125000 / 125050 / 125000 ... ; anything else -> null
function toCents(value) {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0) return null;
    value = value.toFixed(2);
  }
  if (typeof value !== 'string') return null;
  const s = value.replace(/\s|ETB|Birr|ብር/gi, '').trim();
  if (!/^(\d{1,3}(,\d{3})+|\d+)(\.\d{1,2})?$/.test(s)) return null;
  const [whole, frac = ''] = s.replace(/,/g, '').split('.');
  const cents = Number(whole) * 100 + Number((frac + '00').slice(0, 2));
  return Number.isSafeInteger(cents) ? cents : null;
}
const formatCents = c => `${Math.floor(c / 100).toLocaleString('en-US')}.${String(c % 100).padStart(2, '0')}`;

// ---------------------------------------------------------------- text
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" };
function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+\d*);/gi, (m, e) => {
    if (e[0] === '#') { const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10); return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : ''; }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}
const squash = s => String(s ?? '').replace(/\s+/g, ' ').trim();

// Names: case, punctuation, honorifics and spacing do not matter ("Mr TIGIST  ALEMU" == "tigist alemu").
const TITLES = new Set(['mr', 'mrs', 'ms', 'miss', 'dr', 'ato', 'wro', 'wrt', 'w/ro', 'w/rt', 'weyzero', 'weyzerit']);
function nameTokens(name) {
  return squash(String(name || '').normalize('NFC').toLowerCase().replace(/[.,'"()\-_/]/g, ' '))
    .split(' ').filter(t => t && !TITLES.has(t));
}
// True when every word of the shorter name appears in the longer one (receipts sometimes drop the grandfather's name).
function namesMatch(a, b) {
  const x = nameTokens(a), y = nameTokens(b);
  if (!x.length || !y.length) return false;
  const [short, long] = x.length <= y.length ? [x, y] : [y, x];
  return short.every(t => long.includes(t));
}

// Accounts / phone numbers. Receipts often mask the middle ("1000****9876"), and the number of stars does not have to
// equal the number of hidden digits. So: the digits shown before the stars must start our number, the digits after
// them must end it, and at least 4 trailing digits must be visible. Ethiopian phone numbers are compared without the
// country code (+251 9..., 251 7... -> 09..., 07...).
function accountDigits(s) {
  let v = String(s || '').replace(/[^\d*xX]/g, '').replace(/[xX]/g, '*').replace(/\*+/g, '*');
  if (/^251[79*]/.test(v)) v = '0' + v.slice(3);
  return v;
}
function accountsMatch(expected, shown) {
  const e = accountDigits(expected).replace(/\*/g, ''), s = accountDigits(shown);
  if (e.length < 4 || !s) return false;
  if (!s.includes('*')) return e === s;
  const parts = s.split('*');
  if (parts.length !== 2) return false; // more than one masked run: too ambiguous to trust
  const [head, tail] = parts;
  return tail.length >= 4 && e.length >= head.length + tail.length && e.startsWith(head) && e.endsWith(tail);
}

// ---------------------------------------------------------------- dates
// "29-11-2026 14:32:10" in Ethiopian time (UTC+3, no daylight saving) -> Date
function parseEatDate(s) {
  const m = String(s || '').match(/(\d{2})-(\d{2})-(\d{4})\s+(\d{2}):(\d{2})(?::(\d{2}))?/);
  if (!m) return null;
  const [, d, mo, y, h, mi, se = '00'] = m;
  const t = Date.UTC(+y, +mo - 1, +d, +h - 3, +mi, +se);
  return Number.isNaN(t) ? null : new Date(t);
}
function parseLooseDate(s) {
  if (!s) return null;
  const eat = parseEatDate(s);
  if (eat) return eat;
  const t = Date.parse(s);
  return Number.isNaN(t) ? null : new Date(t);
}

// ---------------------------------------------------------------- fetching
const ALLOWED_HOSTS = new Set(['transactioninfo.ethiotelecom.et', 'mb.cbe.com.et']);
const MAX_BYTES = 1024 * 1024;

class FetchProblem extends Error {
  constructor(kind, message) { super(message); this.kind = kind; } // kind: not_found | unreachable
}

// GET an official receipt URL. Returns { status, contentType, body (string) }.
async function fetchOfficial(url, { headers = {}, timeoutMs = 15000, fetchImpl = globalThis.fetch } = {}) {
  const u = new URL(url);
  if (u.protocol !== 'https:' || !ALLOWED_HOSTS.has(u.hostname) || u.username || u.password) throw new Error(`refusing to fetch ${u.hostname}`);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  let res;
  try {
    res = await fetchImpl(u.href, { method: 'GET', headers: { 'User-Agent': 'Mozilla/5.0 (EagleLabsAcademy receipt check)', ...headers }, redirect: 'manual', signal: ctrl.signal });
  } catch (err) {
    clearTimeout(timer);
    throw new FetchProblem('unreachable', err.name === 'AbortError' ? 'The receipt service did not answer in time.' : `The receipt service could not be reached (${err.cause?.code || err.message}).`);
  }
  try {
    if (res.status === 404) throw new FetchProblem('not_found', 'The receipt service says this receipt does not exist.');
    if (res.status >= 300 && res.status < 400) throw new FetchProblem('unreachable', `The receipt service redirected elsewhere (HTTP ${res.status}); not followed.`);
    let body = '';
    if (res.body && typeof res.body.getReader === 'function') {
      const reader = res.body.getReader();
      const chunks = [];
      let size = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > MAX_BYTES) { ctrl.abort(); throw new FetchProblem('unreachable', 'The receipt service sent an unexpectedly large answer.'); }
        chunks.push(value);
      }
      body = Buffer.concat(chunks.map(c => Buffer.from(c))).toString('utf8');
    } else {
      body = String(await res.text()).slice(0, MAX_BYTES);
    }
    return { status: res.status, contentType: (res.headers?.get?.('content-type') || ''), body };
  } finally { clearTimeout(timer); }
}

module.exports = {
  toCents, formatCents, decodeEntities, squash, nameTokens, namesMatch, accountDigits, accountsMatch,
  parseEatDate, parseLooseDate, fetchOfficial, FetchProblem, ALLOWED_HOSTS,
};
