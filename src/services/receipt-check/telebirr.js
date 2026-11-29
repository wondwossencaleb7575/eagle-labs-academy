'use strict';
// Telebirr: reads the public receipt page that Ethio Telecom publishes for every transaction
//   https://transactioninfo.ethiotelecom.et/receipt/{TRANSACTION_ID}
// (the link in the Telebirr SMS). This is not an official API: the page layout can change, and the page only answers
// requests from Ethiopian networks, so this check must run on a machine in Ethiopia (see docs/RECEIPT_CHECKER.md).
//
// The receipt is a set of HTML tables of "label | value" cells (labels are bilingual, e.g. "የከፋዩ ስም/Payer Name").
// The invoice part puts its labels in one row and the values in the row below. Both layouts are handled.
const { decodeEntities, squash } = require('./common');

const HOST = 'transactioninfo.ethiotelecom.et';
const ID = /^[A-Z]{2,3}[A-Z0-9]{6,9}$/;

// Accepts a transaction ID ("CK12AB34CD") or the receipt link from the SMS. Returns the ID or null.
function normalizeReference(input) {
  let s = String(input || '').trim();
  const m = s.match(/^https?:\/\/transactioninfo\.ethiotelecom\.et\/receipt\/([A-Za-z0-9]+)\/?(?:[?#].*)?$/i);
  if (m) s = m[1];
  s = s.toUpperCase();
  return ID.test(s) ? s : null;
}
const receiptUrl = id => `https://${HOST}/receipt/${encodeURIComponent(id)}`;

// HTML -> rows of cell texts.
function tableRows(html) {
  const rows = [];
  const body = String(html).replace(/<!--[\s\S]*?-->/g, '').replace(/<(script|style)[\s\S]*?<\/\1>/gi, '');
  for (const tr of body.match(/<tr[\s\S]*?<\/tr>/gi) || []) {
    const cells = [];
    for (const td of tr.match(/<t[dh][\s\S]*?<\/t[dh]>/gi) || []) {
      cells.push(squash(decodeEntities(td.replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]+>/g, ' '))));
    }
    if (cells.some(Boolean)) rows.push(cells);
  }
  return rows;
}

const LABELS = {
  payerName: /payer\s*name/i,
  payerPhone: /payer\s*telebirr\s*no/i,
  receiverName: /credited\s*party\s*name/i,
  receiverAccount: /credited\s*party\s*account\s*no/i,
  status: /transaction\s*status/i,
  bankAccount: /bank\s*account\s*number/i,
  invoiceNo: /invoice\s*no/i,
  date: /payment\s*date/i,
  settledAmount: /settled\s*amount/i,
  totalPaid: /total\s*paid\s*amount/i,
  reason: /payment\s*reason/i,
};
const ANY_LABEL = new RegExp(Object.values(LABELS).map(r => r.source).join('|') + '|stamp\\s*duty|discount\\s*amount|service\\s*fee|payment\\s*mode|payment\\s*channel|total\\s*amount\\s*in\\s*word|payer\\s*account\\s*type|payer\\s*tin|vat\\s*reg', 'i');
const isLabel = s => ANY_LABEL.test(s) || (/[ሀ-፿]/.test(s) && /\/\s*$/.test(s));

function valueFor(rows, label) {
  for (let r = 0; r < rows.length; r++) {
    for (let c = 0; c < rows[r].length; c++) {
      const cell = rows[r][c];
      if (!label.test(cell)) continue;
      // label and value in the same cell: "Payer Name: ABEBE"
      const inline = cell.replace(/^.*?:\s*/, '');
      if (cell.includes(':') && inline && !label.test(inline)) return inline;
      const right = rows[r][c + 1];
      if (right && !isLabel(right)) return right;
      const below = rows[r + 1] && rows[r + 1][c];
      if (below && !isLabel(below)) return below;
    }
  }
  return undefined;
}

// Returns { ok: true, receipt } or { ok: false, kind: 'not_found' | 'unreadable', message }.
function parse(html) {
  const text = String(html || '');
  if (/this request is not correct/i.test(text)) return { ok: false, kind: 'not_found', message: 'Telebirr says this transaction ID is not valid.' };
  if (!/telebirr/i.test(text)) return { ok: false, kind: 'unreadable', message: 'The page is not a Telebirr receipt (the layout may have changed).' };
  const rows = tableRows(text);
  const v = {};
  for (const [k, re] of Object.entries(LABELS)) v[k] = valueFor(rows, re);
  if (!v.invoiceNo || !v.settledAmount) {
    return { ok: false, kind: 'unreadable', message: 'The Telebirr receipt could not be read: the transaction number or amount was not found (the layout may have changed).' };
  }
  let bankAccountNumber, bankAccountName;
  if (v.bankAccount) {
    const m = v.bankAccount.match(/^([\d*]{6,})\s+(.+)$/);
    if (m) { bankAccountNumber = m[1]; bankAccountName = m[2]; } else bankAccountNumber = v.bankAccount;
  }
  return {
    ok: true,
    receipt: {
      provider: 'telebirr',
      transactionId: v.invoiceNo.toUpperCase(),
      status: v.status || null,
      amount: v.settledAmount,          // the amount transferred to the receiver (before the payer's fees)
      totalPaid: v.totalPaid || null,
      currency: 'ETB',
      date: v.date || null,
      payerName: v.payerName || null,
      payerAccount: v.payerPhone || null,
      receiverName: v.receiverName || null,
      receiverAccount: v.receiverAccount || null,
      bankAccountNumber: bankAccountNumber || null,
      bankAccountName: bankAccountName || null,
      reason: v.reason || null,
    },
  };
}

module.exports = { HOST, normalizeReference, receiptUrl, parse, tableRows };
