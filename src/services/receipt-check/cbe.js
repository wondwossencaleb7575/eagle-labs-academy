'use strict';
// Commercial Bank of Ethiopia.
//
// Current receipts (CBE app, since mid-2026) are shared as a link https://mbreciept.cbe.com.et/{RECEIPT_ID} or a QR
// code. The receipt web page loads its data from a public JSON endpoint:
//   https://mb.cbe.com.et/api/v1/transactions/public/transaction-detail/{RECEIPT_ID}
// which needs the same app headers the receipt page sends. Those values belong to CBE's web app and may change; they
// can be overridden with CBE_RECEIPT_APP_ID / CBE_RECEIPT_APP_VERSION without a code change.
//
// Older receipts only show an FT reference (e.g. FT26ABC12345); their PDF service (apps.cbe.com.et:100, needs the last
// 8 digits of the receiving account) is reported unreachable since July 2026, so for those we only build the official
// link for a person to open, and never claim a verification.
//
// Not an official API: if CBE changes it, the check reports "unreadable" and the payment goes to manual review.
const { toCents } = require('./common');

const API = 'https://mb.cbe.com.et/api/v1/transactions/public/transaction-detail/';
const DEFAULT_HEADERS = {
  'X-App-ID': 'd1292e42-7400-49de-a2d3-9731caa4c819',
  'X-App-Version': '0a01980b-9859-1369-8198-59f403820000',
  Origin: 'https://mbreciept.cbe.com.et',
  Referer: 'https://mbreciept.cbe.com.et/',
  Accept: 'application/json',
};
const headers = () => ({
  ...DEFAULT_HEADERS,
  ...(process.env.CBE_RECEIPT_APP_ID ? { 'X-App-ID': process.env.CBE_RECEIPT_APP_ID } : {}),
  ...(process.env.CBE_RECEIPT_APP_VERSION ? { 'X-App-Version': process.env.CBE_RECEIPT_APP_VERSION } : {}),
});

const FT = /^FT[A-Z0-9]{8,12}$/;
const TOKEN = /^(?:v\d{1,2}-)?[A-Za-z0-9]{10,64}$/;

// Returns { kind: 'receipt_id', id } | { kind: 'ft', ref, suffix } | null
function normalizeReference(input) {
  const s = String(input || '').trim();
  let m = s.match(/^https?:\/\/mbreciept\.cbe\.com\.et\/([A-Za-z0-9-]+)\/?(?:[?#].*)?$/i);
  const candidate = m ? m[1] : s;
  // dashed legacy link: mbreciept.cbe.com.et/FT26ABC12345-12345678
  m = candidate.match(/^(FT[A-Za-z0-9]{8,12})-?(\d{8})?$/i);
  if (m) return { kind: 'ft', ref: m[1].toUpperCase(), suffix: m[2] || null };
  m = s.match(/^https?:\/\/apps\.cbe\.com\.et(?::100)?\/?\?id=(FT[A-Za-z0-9]{8,12})(\d{8})$/i);
  if (m) return { kind: 'ft', ref: m[1].toUpperCase(), suffix: m[2] };
  if (TOKEN.test(candidate) && !FT.test(candidate.toUpperCase())) return { kind: 'receipt_id', id: candidate };
  return null;
}

const apiUrl = id => API + encodeURIComponent(id);
function officialLink(ref, accountSuffix) {
  if (ref.kind === 'receipt_id') return `https://mbreciept.cbe.com.et/${encodeURIComponent(ref.id)}`;
  const suffix = ref.suffix || (accountSuffix ? String(accountSuffix).replace(/\D/g, '').slice(-8) : '');
  return suffix.length === 8 ? `https://apps.cbe.com.et:100/?id=${ref.ref}${suffix}` : null;
}

const str = v => (typeof v === 'string' ? v.trim() || null : typeof v === 'number' && Number.isFinite(v) ? String(v) : null);

// JSON body -> { ok: true, receipt } | { ok: false, kind, message }
function parse(body) {
  let j;
  try { j = JSON.parse(String(body)); } catch { return { ok: false, kind: 'unreadable', message: 'CBE answered with something that is not a receipt (the service may have changed).' }; }
  if (!j || typeof j !== 'object' || Array.isArray(j)) return { ok: false, kind: 'unreadable', message: 'CBE answered with an unexpected format.' };
  if (!str(j.id)) {
    const detail = str(j.detail) || str(j.title) || str(j.message);
    if (detail && /invalid|tampered|not\s*found/i.test(detail)) return { ok: false, kind: 'not_found', message: `CBE does not recognise this receipt ID (${detail}).` };
    return { ok: false, kind: 'unreadable', message: 'CBE answered without a transaction (the service may have changed).' };
  }
  const amountRaw = j.amountCredited ?? j.amountDebited;
  if (toCents(amountRaw) == null) return { ok: false, kind: 'unreadable', message: 'The CBE receipt has no readable amount.' };
  return {
    ok: true,
    receipt: {
      provider: 'cbe',
      // "id" in this answer is the bank's transaction number (FT...), not the share token used to look it up. One
      // transfer can have several share links, so the transaction number is what must be unique per payment.
      transactionId: str(j.id).toUpperCase(),
      status: str(j.status) || null,
      amount: typeof amountRaw === 'number' ? amountRaw.toFixed(2) : str(amountRaw),
      currency: (str(j.creditCurrency) || str(j.currency) || 'ETB').toUpperCase(),
      date: Array.isArray(j.dateTimes) ? str(j.dateTimes[0]) : str(j.dateTime) || str(j.transactionDate),
      payerName: str(j.debitAccountHolder),
      payerAccount: str(j.debitAccountNo),
      receiverName: str(j.creditAccountHolder),
      receiverAccount: str(j.creditAccountNo),
      reason: Array.isArray(j.paymentDetails) ? str(j.paymentDetails[0]) : null,
    },
  };
}

module.exports = { normalizeReference, apiUrl, officialLink, parse, headers };
