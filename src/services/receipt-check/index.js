'use strict';
// Payment receipt checker for Telebirr and CBE transfers made to the academy's own accounts.
//
//   const { check } = require('./services/receipt-check');
//   const r = await check({
//     provider: 'telebirr',                       // or 'cbe'
//     reference: 'CK12AB34CD',                    // ID or the receipt link the student pasted
//     expect: { amount: '1000.00', currency: 'ETB', receiverNames: ['Eagle Labs ...'], receiverAccounts: ['0911...'],
//               notBefore: approvedAt, maxAgeDays: 45 },
//   });
//
// r.outcome is one of:
//   verified          every check passed (receiver, amount, currency, status, date, reference)
//   mismatch          the receipt exists but something is wrong (r.checks says what) - do not approve
//   incomplete        the receipt was read but something could not be confirmed - a person must look
//   not_found         the provider says the receipt does not exist
//   unreadable        the provider answered but the page/format was not understood (layout probably changed)
//   unreachable       the provider could not be reached (e.g. not running in Ethiopia, network down)
//   manual            this kind of reference cannot be checked automatically; r.link opens the official receipt
//   invalid_reference the input is not a Telebirr/CBE reference
// Every outcome except "verified" means: verify by hand. The checker never approves anything by itself; the payment
// workflow decides what to do with the result. r.transactionId is the provider's own transaction number: store it
// with a unique constraint so one transfer can never pay twice.
const common = require('./common');
const telebirr = require('./telebirr');
const cbe = require('./cbe');

const PROVIDERS = ['telebirr', 'cbe'];

// Shown to people in Addis Ababa time.
const eat = d => `${new Date(d.getTime() + 3 * 3600e3).toISOString().slice(0, 16).replace('T', ' ')} (Addis Ababa)`;

function evaluate(receipt, expect, now) {
  const checks = [];
  const add = (name, state, detail) => checks.push({ name, state, detail });

  // Receiver: must be one of our accounts.
  const names = (expect.receiverNames || []).filter(Boolean);
  const accounts = (expect.receiverAccounts || []).filter(Boolean);
  if (!names.length && !accounts.length) add('receiver', 'unknown', 'No receiving account is configured to compare with.');
  else {
    const shownAccounts = [receipt.receiverAccount, receipt.bankAccountNumber].filter(Boolean);
    const shownNames = [receipt.receiverName, receipt.bankAccountName].filter(Boolean);
    const nameOk = names.length ? shownNames.some(s => names.some(n => common.namesMatch(n, s))) : null;
    const acctOk = accounts.length && shownAccounts.length ? shownAccounts.some(s => accounts.some(a => common.accountsMatch(a, s))) : null;
    const shown = [shownNames.join(' / '), shownAccounts.join(' / ')].filter(Boolean).join(', ') || 'nothing shown';
    if (nameOk === false || acctOk === false) add('receiver', 'fail', `Paid to ${shown}, which is not the academy's account.`);
    else if (nameOk || acctOk) add('receiver', 'pass', `Paid to ${shown}.`);
    else add('receiver', 'unknown', `The receipt does not show who received the money (${shown}).`);
  }

  // Amount: at least the expected amount, compared in cents.
  const want = common.toCents(String(expect.amount ?? ''));
  const got = common.toCents(receipt.amount);
  if (want == null) add('amount', 'unknown', 'No expected amount given.');
  else if (got == null) add('amount', 'unknown', `The amount on the receipt (${receipt.amount}) could not be read.`);
  else if (got < want) add('amount', 'fail', `Received ${common.formatCents(got)} ${receipt.currency}, expected ${common.formatCents(want)}.`);
  else add('amount', 'pass', `${common.formatCents(got)} ${receipt.currency}${got > want ? ` (more than the ${common.formatCents(want)} expected)` : ''}.`);

  // Currency
  const cur = (expect.currency || 'ETB').toUpperCase();
  if ((receipt.currency || '').toUpperCase() === cur) add('currency', 'pass', cur);
  else add('currency', 'fail', `Receipt is in ${receipt.currency || 'an unknown currency'}, expected ${cur}.`);

  // Status
  const st = String(receipt.status || '');
  if (receipt.provider === 'telebirr') {
    if (/^completed?$/i.test(st.trim())) add('status', 'pass', st);
    else if (!st) add('status', 'unknown', 'The receipt does not show a transaction status.');
    else add('status', 'fail', `Transaction status is "${st}".`);
  } else if (st && /fail|revers|pending|cancel|declin|refund/i.test(st)) add('status', 'fail', `Transaction status is "${st}".`);
  else add('status', 'pass', st || 'Recorded by the bank.');

  // Date: not before the application was approved (5 minutes of clock tolerance), and not too old.
  const when = receipt.provider === 'telebirr' ? common.parseEatDate(receipt.date) : common.parseLooseDate(receipt.date);
  if (!when) add('date', 'unknown', `The payment date (${receipt.date || 'missing'}) could not be read.`);
  else {
    const notBefore = expect.notBefore ? new Date(expect.notBefore) : null;
    const maxAge = (Number(expect.maxAgeDays) || 45) * 86400e3;
    if (notBefore && when.getTime() < notBefore.getTime() - 5 * 60e3) add('date', 'fail', `Paid on ${eat(when)}, before this payment was due (${eat(notBefore)}).`);
    else if (now - when.getTime() > maxAge) add('date', 'fail', `Paid on ${eat(when)}, more than ${expect.maxAgeDays || 45} days ago.`);
    else if (when.getTime() - now > 10 * 60e3) add('date', 'fail', `Payment date ${eat(when)} is in the future.`);
    else add('date', 'pass', eat(when));
  }
  return checks;
}

function summarize(base, receipt, checks) {
  const failed = checks.filter(c => c.state === 'fail');
  const unknown = checks.filter(c => c.state === 'unknown');
  const outcome = failed.length ? 'mismatch' : unknown.length ? 'incomplete' : 'verified';
  const message = outcome === 'verified' ? 'The official receipt matches this payment.'
    : outcome === 'mismatch' ? `Do not approve: ${failed.map(c => c.detail).join(' ')}`
      : `Check by hand: ${unknown.map(c => c.detail).join(' ')}`;
  return { ...base, outcome, message, transactionId: receipt.transactionId, receipt, checks };
}

// A server error page is "unreachable" (try later), not "the layout changed". `raw` is kept (trimmed) so a changed
// layout can be inspected and the parser fixed.
function serviceError(base, parsed, httpStatus, raw) {
  const sample = String(raw || '').slice(0, 2000);
  if (parsed.kind === 'unreadable' && httpStatus >= 400) return { ...base, outcome: 'unreachable', message: `The receipt service returned an error (HTTP ${httpStatus}).`, raw: sample };
  return { ...base, outcome: parsed.kind, message: parsed.message, raw: parsed.kind === 'unreadable' ? sample : undefined };
}

// options.fetchImpl: injectable fetch (tests, or a relay). options.body: parse this provider answer instead of fetching
// (used by the command-line tool's --from-file and by a relay that fetched the page from Ethiopia).
async function check({ provider, reference, expect = {} }, { fetchImpl, body, now = Date.now(), timeoutMs } = {}) {
  if (!PROVIDERS.includes(provider)) return { outcome: 'invalid_reference', provider, message: 'Unknown payment method.' };

  if (provider === 'telebirr') {
    const id = telebirr.normalizeReference(reference);
    if (!id) return { outcome: 'invalid_reference', provider, message: 'That is not a Telebirr transaction ID (example: CK12AB34CD) or receipt link.' };
    const base = { provider, reference: id, link: telebirr.receiptUrl(id) };
    let raw = body, httpStatus = 200;
    if (raw == null) {
      try { ({ body: raw, status: httpStatus } = await common.fetchOfficial(base.link, { fetchImpl, timeoutMs })); } catch (err) {
        if (err instanceof common.FetchProblem) return { ...base, outcome: err.kind, message: err.message + (err.kind === 'unreachable' ? ' Telebirr receipts only open from Ethiopian networks.' : '') };
        throw err;
      }
    }
    const parsed = telebirr.parse(raw);
    if (!parsed.ok) return serviceError(base, parsed, httpStatus, raw);
    const checks = evaluate(parsed.receipt, expect, now);
    checks.unshift(parsed.receipt.transactionId === id
      ? { name: 'reference', state: 'pass', detail: id }
      : { name: 'reference', state: 'fail', detail: `The receipt is for ${parsed.receipt.transactionId}, not ${id}.` });
    return summarize(base, parsed.receipt, checks);
  }

  const ref = cbe.normalizeReference(reference);
  if (!ref) return { outcome: 'invalid_reference', provider, message: 'That is not a CBE receipt link, Receipt ID or FT reference.' };
  if (ref.kind === 'ft') {
    const link = cbe.officialLink(ref, expect.receiverAccounts && expect.receiverAccounts[0]);
    return { provider, reference: ref.ref, transactionId: ref.ref, link, outcome: 'manual',
      message: 'Older CBE reference (FT...). CBE no longer answers automatic checks for these reliably: ask the student for the receipt link from the CBE app, or open the official receipt and compare it by hand.' };
  }
  const base = { provider, reference: ref.id, link: cbe.officialLink(ref) };
  let raw = body, httpStatus = 200;
  if (raw == null) {
    try {
      ({ body: raw, status: httpStatus } = await common.fetchOfficial(cbe.apiUrl(ref.id), { headers: cbe.headers(), fetchImpl, timeoutMs }));
    } catch (err) {
      if (err instanceof common.FetchProblem) return { ...base, outcome: err.kind, message: err.message };
      throw err;
    }
  }
  const parsed = cbe.parse(raw);
  if (!parsed.ok) return serviceError(base, parsed, httpStatus, raw);
  return summarize(base, parsed.receipt, evaluate(parsed.receipt, expect, now));
}

module.exports = { check, evaluate, PROVIDERS, telebirr, cbe, common };
