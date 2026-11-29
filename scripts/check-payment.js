#!/usr/bin/env node
'use strict';
// Checks a Telebirr or CBE payment against the official receipt.
// Run it on a computer in Ethiopia (Telebirr's receipt pages only answer Ethiopian networks).
//
//   node scripts/check-payment.js telebirr CK12AB34CD --amount 1000
//   node scripts/check-payment.js cbe https://mbreciept.cbe.com.et/fHCx... --amount 1500 --after 2026-11-20
//
// Who should have received the money comes from the options or, by default, from the environment (.env):
//   TELEBIRR_RECEIVER_NAME, TELEBIRR_RECEIVER_ACCOUNT  (name and phone number of the academy's Telebirr account)
//   CBE_RECEIVER_NAME, CBE_RECEIVER_ACCOUNT            (account holder name and account number at CBE)
//
// Options:
//   --amount N          expected amount in ETB (required)
//   --name "..."        receiver name to expect (repeatable; overrides the environment)
//   --account N         receiver account / phone to expect (repeatable; overrides the environment)
//   --after YYYY-MM-DD  the payment must not be older than this date (e.g. when the application was approved)
//   --max-age DAYS      reject receipts older than this (default 45)
//   --json              print the full result as JSON
//   --save FILE         save the provider's raw answer to FILE (send it to the developer if the layout changed)
//   --from-file FILE    check a saved raw answer instead of contacting the provider
//
// Exit code: 0 verified, 1 mismatch, 2 needs a person (incomplete / manual / unreadable / not found / unreachable),
// 3 wrong usage.
const fs = require('fs');
const { check } = require('../src/services/receipt-check');
const { fetchOfficial, toCents, formatCents } = require('../src/services/receipt-check/common');

function parseArgs(argv) {
  const a = { _: [], name: [], account: [] };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const next = () => { const v = argv[++i]; if (v === undefined) throw new Error(`${k} needs a value`); return v; };
    if (k === '--amount') a.amount = next();
    else if (k === '--name') a.name.push(next());
    else if (k === '--account') a.account.push(next());
    else if (k === '--after') a.after = next();
    else if (k === '--max-age') a.maxAge = next();
    else if (k === '--json') a.json = true;
    else if (k === '--save') a.save = next();
    else if (k === '--from-file') a.fromFile = next();
    else if (k === '-h' || k === '--help') a.help = true;
    else if (k.startsWith('--')) throw new Error(`unknown option ${k}`);
    else a._.push(k);
  }
  return a;
}

const USAGE = 'usage: node scripts/check-payment.js <telebirr|cbe> <transaction id or receipt link> --amount N [--after YYYY-MM-DD] [--name "..."] [--account N] [--json] [--save FILE] [--from-file FILE]';
const ICON = { pass: '✔', fail: '✘', unknown: '?' };
const COLOR = process.stdout.isTTY ? { pass: '\x1b[32m', fail: '\x1b[31m', unknown: '\x1b[33m', reset: '\x1b[0m', bold: '\x1b[1m' } : { pass: '', fail: '', unknown: '', reset: '', bold: '' };

async function main(argv) {
  let a;
  try { a = parseArgs(argv); } catch (err) { console.error(err.message); console.error(USAGE); return 3; }
  if (a.help) { console.log(USAGE); return 0; }
  const [provider, reference] = a._;
  if (!['telebirr', 'cbe'].includes(provider) || !reference || !a.amount) { console.error(USAGE); return 3; }
  const env = process.env, P = provider.toUpperCase();
  const expect = {
    amount: a.amount,
    currency: 'ETB',
    receiverNames: a.name.length ? a.name : [env[`${P}_RECEIVER_NAME`]].filter(Boolean),
    receiverAccounts: a.account.length ? a.account : [env[`${P}_RECEIVER_ACCOUNT`]].filter(Boolean),
    notBefore: a.after ? new Date(`${a.after}T00:00:00+03:00`) : undefined,
    maxAgeDays: a.maxAge ? Number(a.maxAge) : 45,
  };
  if (expect.notBefore && Number.isNaN(expect.notBefore.getTime())) { console.error('--after must be YYYY-MM-DD'); return 3; }
  if (!expect.receiverNames.length && !expect.receiverAccounts.length) {
    console.error(`Set ${P}_RECEIVER_NAME / ${P}_RECEIVER_ACCOUNT in .env or pass --name / --account, so the receiver can be checked.`);
    return 3;
  }

  const opts = {};
  if (a.fromFile) opts.body = fs.readFileSync(a.fromFile, 'utf8');
  else if (a.save) {
    // Capture the raw answer while checking, so a changed layout can be examined and the parser fixed.
    opts.fetchImpl = async (url, init) => {
      const res = await fetch(url, init);
      const text = await res.text();
      fs.writeFileSync(a.save, text);
      return new Response(text, { status: res.status, headers: res.headers });
    };
  }
  const r = await check({ provider, reference, expect }, opts);

  if (a.json) console.log(JSON.stringify(r, null, 2));
  else {
    const c = COLOR;
    console.log(`\n${c.bold}${provider === 'telebirr' ? 'Telebirr' : 'CBE'} ${r.reference || reference}${c.reset}`);
    if (r.link) console.log(`Official receipt: ${r.link}`);
    if (r.receipt) {
      const x = r.receipt;
      console.log(`From: ${x.payerName || '?'} (${x.payerAccount || '?'})  To: ${x.receiverName || x.bankAccountName || '?'} (${x.receiverAccount || x.bankAccountNumber || '?'})`);
      const cents = toCents(x.amount);
      console.log(`Amount: ${cents == null ? x.amount : formatCents(cents)} ${x.currency}  Date: ${x.date || '?'}  Status: ${x.status || '?'}  Transaction: ${x.transactionId}`);
      for (const ch of r.checks) console.log(`  ${c[ch.state]}${ICON[ch.state]} ${ch.name.padEnd(9)}${c.reset} ${ch.detail}`);
    }
    const tone = r.outcome === 'verified' ? 'pass' : r.outcome === 'mismatch' ? 'fail' : 'unknown';
    console.log(`\n${c[tone]}${c.bold}${r.outcome.toUpperCase()}${c.reset}  ${r.message}`);
    if (r.outcome === 'unreadable') console.log('The layout may have changed. Run again with --save receipt.html and send the file to the developer.');
    if (a.save && !a.fromFile) console.log(`Raw answer saved to ${a.save}`);
    console.log('');
  }
  return r.outcome === 'verified' ? 0 : r.outcome === 'mismatch' ? 1 : 2;
}

if (require.main === module) {
  try { require('fs').existsSync('.env') && process.loadEnvFile?.('.env'); } catch { /* .env is optional */ }
  main(process.argv.slice(2)).then(code => { process.exitCode = code; }, err => { console.error(err.message); process.exitCode = 2; });
}
module.exports = { main, parseArgs, fetchOfficial };
