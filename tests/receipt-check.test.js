'use strict';
// Payment receipt checker (Telebirr, CBE). Runs offline: the provider is replaced by a fake fetch or a saved answer.
// The fixtures in tests/fixtures/receipts are SYNTHETIC (see the README there), not real receipts.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const rc = require('../src/services/receipt-check');
const { toCents, namesMatch, accountsMatch, parseEatDate } = rc.common;

const FIX = path.join(__dirname, 'fixtures', 'receipts');
const TELEBIRR = fs.readFileSync(path.join(FIX, 'telebirr-receipt.synthetic.html'), 'utf8');
const CBE = fs.readFileSync(path.join(FIX, 'cbe-receipt.synthetic.json'), 'utf8');
const NOW = Date.parse('2026-11-29T09:00:00Z');

const telebirrExpect = { amount: '1000', currency: 'ETB', receiverNames: ['Tigist Alemu'], receiverAccounts: ['0911004321'], notBefore: '2026-11-27T00:00:00Z' };
const cbeExpect = { amount: '1500.00', receiverNames: ['Tigist Alemu Bekele'], receiverAccounts: ['1000123459876'], notBefore: '2026-11-20T00:00:00Z' };

// A fake provider: records the URL and headers it was called with.
function fakeFetch(status, body, calls = []) {
  return async (url, init) => { calls.push({ url, init }); return new Response(body, { status, headers: { 'content-type': 'text/html' } }); };
}

test('money is exact: cents, thousands separators, no floating point', () => {
  assert.equal(toCents('1,000.00 Birr'), 100000);
  assert.equal(toCents('1250.5'), 125050);
  assert.equal(toCents(0.1 + 0.2), 30);
  assert.equal(toCents('1,25.00'), null);
  assert.equal(toCents('1e3'), null);
  assert.equal(toCents('-5'), null);
  assert.equal(toCents('12.345'), null);
});

test('names, masked accounts and Ethiopian time', () => {
  assert.ok(namesMatch('Tigist Alemu', 'Mr TIGIST  ALEMU Bekele'));
  assert.ok(!namesMatch('Tigist Alemu', 'Tigist Abebe'));
  assert.ok(!namesMatch('', 'Tigist'));
  assert.ok(accountsMatch('0911004321', '2519****4321'), 'phone with and without country code, masked');
  assert.ok(accountsMatch('1000123459876', '1000****9876'));
  assert.ok(!accountsMatch('1000123459876', '1000****9877'));
  assert.ok(!accountsMatch('0911004321', '****21'), 'too few digits shown to be sure');
  assert.equal(parseEatDate('28-11-2026 14:32:10').toISOString(), '2026-11-28T11:32:10.000Z');
});

test('Telebirr: a matching receipt is verified, fetched only from the official host', async () => {
  const calls = [];
  const r = await rc.check({ provider: 'telebirr', reference: 'https://transactioninfo.ethiotelecom.et/receipt/ck12ab34cd', expect: telebirrExpect },
    { fetchImpl: fakeFetch(200, TELEBIRR, calls), now: NOW });
  assert.equal(r.outcome, 'verified', JSON.stringify(r.checks));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://transactioninfo.ethiotelecom.et/receipt/CK12AB34CD');
  assert.equal(calls[0].init.redirect, 'manual');
  assert.equal(r.transactionId, 'CK12AB34CD');
  assert.equal(r.receipt.receiverName, 'Mr Tigist Alemu Bekele', 'the commented-out row is ignored');
  assert.equal(r.receipt.payerName, 'Abebe Kebede Tadesse');
  assert.equal(r.receipt.amount, '1,000.00 Birr');
  assert.equal(r.receipt.status, 'Completed');
  assert.deepEqual(r.checks.map(c => `${c.name}:${c.state}`), ['reference:pass', 'receiver:pass', 'amount:pass', 'currency:pass', 'status:pass', 'date:pass']);
});

test('Telebirr: wrong receiver, short amount, old or early date, failed status are mismatches', async () => {
  const run = (expect, body = TELEBIRR, now = NOW) => rc.check({ provider: 'telebirr', reference: 'CK12AB34CD', expect }, { body, now });
  let r = await run({ ...telebirrExpect, receiverNames: ['Eagle Labs Academy'], receiverAccounts: ['0922000000'] });
  assert.equal(r.outcome, 'mismatch');
  assert.match(r.message, /not the academy's account/);
  r = await run({ ...telebirrExpect, receiverNames: ['Tigist Alemu'], receiverAccounts: ['0922000000'] });
  assert.equal(r.outcome, 'mismatch', 'right name but another phone number');
  r = await run({ ...telebirrExpect, amount: '1500' });
  assert.equal(r.outcome, 'mismatch');
  assert.match(r.message, /Received 1,000.00 ETB, expected 1,500.00/);
  r = await run({ ...telebirrExpect, notBefore: '2026-11-28T12:00:00Z' });
  assert.equal(r.outcome, 'mismatch', 'paid before the application was approved (reused old receipt)');
  r = await run(telebirrExpect, TELEBIRR, Date.parse('2027-03-01T00:00:00Z'));
  assert.equal(r.outcome, 'mismatch', 'too old');
  r = await run(telebirrExpect, TELEBIRR.replace('>Completed<', '>Failed<'));
  assert.equal(r.outcome, 'mismatch');
  r = await run({ ...telebirrExpect, amount: '900' });
  assert.equal(r.outcome, 'verified');
  assert.match(r.checks.find(c => c.name === 'amount').detail, /more than/);
});

test('Telebirr: a receipt for another transaction id is refused', async () => {
  const r = await rc.check({ provider: 'telebirr', reference: 'CK99ZZ99ZZ', expect: telebirrExpect }, { body: TELEBIRR, now: NOW });
  assert.equal(r.outcome, 'mismatch');
  assert.match(r.message, /for CK12AB34CD, not CK99ZZ99ZZ/);
});

test('Telebirr: not found, layout change, unreachable, missing receiver details', async () => {
  let r = await rc.check({ provider: 'telebirr', reference: 'CK12AB34CD', expect: telebirrExpect }, { body: '<html><body>This request is not correct</body></html>' });
  assert.equal(r.outcome, 'not_found');
  r = await rc.check({ provider: 'telebirr', reference: 'CK12AB34CD', expect: telebirrExpect }, { body: '<html><body><div>telebirr</div><p>A brand new design</p></body></html>' });
  assert.equal(r.outcome, 'unreadable');
  assert.match(r.raw, /brand new design/, 'the raw answer is kept so the parser can be fixed');
  r = await rc.check({ provider: 'telebirr', reference: 'CK12AB34CD', expect: telebirrExpect }, { fetchImpl: async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); } });
  assert.equal(r.outcome, 'unreachable');
  assert.match(r.message, /Ethiopian networks/);
  assert.equal(r.link, 'https://transactioninfo.ethiotelecom.et/receipt/CK12AB34CD', 'a person can still open it');
  r = await rc.check({ provider: 'telebirr', reference: 'CK12AB34CD', expect: telebirrExpect }, { fetchImpl: fakeFetch(503, '<html>Service Unavailable</html>') });
  assert.equal(r.outcome, 'unreachable');
  r = await rc.check({ provider: 'telebirr', reference: 'CK12AB34CD', expect: telebirrExpect }, { fetchImpl: fakeFetch(302, '') });
  assert.equal(r.outcome, 'unreachable', 'redirects are not followed');
  r = await rc.check({ provider: 'telebirr', reference: 'CK12AB34CD', expect: { amount: '1000' } }, { body: TELEBIRR, now: NOW });
  assert.equal(r.outcome, 'incomplete', 'without our account details nothing can be verified');
});

test('references are validated: no other hosts, paths or junk reach the network', async () => {
  const calls = [];
  for (const bad of ['', '../../etc/passwd', 'CK12AB34CD/../x', 'https://evil.example/receipt/CK12AB34CD', 'http://transactioninfo.ethiotelecom.et.evil.com/receipt/CK12AB34CD', 'CK12 AB34CD', '<script>']) {
    const r = await rc.check({ provider: 'telebirr', reference: bad, expect: telebirrExpect }, { fetchImpl: fakeFetch(200, TELEBIRR, calls) });
    assert.equal(r.outcome, 'invalid_reference', bad);
  }
  for (const bad of ['https://evil.example/fHCxAbcdef123456', 'fHCx/../../x', 'a b c']) {
    const r = await rc.check({ provider: 'cbe', reference: bad, expect: cbeExpect }, { fetchImpl: fakeFetch(200, CBE, calls) });
    assert.equal(r.outcome, 'invalid_reference', bad);
  }
  assert.equal(calls.length, 0);
  assert.equal((await rc.check({ provider: 'paypal', reference: 'x', expect: {} })).outcome, 'invalid_reference');
  await assert.rejects(rc.common.fetchOfficial('https://example.com/x'), /refusing/);
  await assert.rejects(rc.common.fetchOfficial('http://transactioninfo.ethiotelecom.et/receipt/X'), /refusing/);
});

test('CBE: receipt link -> JSON lookup with the receipt-page headers; FT number is the transaction id', async () => {
  const calls = [];
  const r = await rc.check({ provider: 'cbe', reference: 'https://mbreciept.cbe.com.et/fHCxExampleRcpt01', expect: cbeExpect }, { fetchImpl: fakeFetch(200, CBE, calls), now: NOW });
  assert.equal(r.outcome, 'verified', JSON.stringify(r.checks));
  assert.equal(calls[0].url, 'https://mb.cbe.com.et/api/v1/transactions/public/transaction-detail/fHCxExampleRcpt01');
  assert.equal(calls[0].init.headers.Origin, 'https://mbreciept.cbe.com.et');
  assert.ok(calls[0].init.headers['X-App-ID']);
  assert.equal(r.transactionId, 'FT26333ABC12', 'two share links of one transfer give the same transaction id');
  assert.equal(r.link, 'https://mbreciept.cbe.com.et/fHCxExampleRcpt01');

  let bad = await rc.check({ provider: 'cbe', reference: 'fHCxExampleRcpt01', expect: { ...cbeExpect, receiverAccounts: ['1000123450000'] } }, { body: CBE, now: NOW });
  assert.equal(bad.outcome, 'mismatch');
  bad = await rc.check({ provider: 'cbe', reference: 'fHCxExampleRcpt01', expect: { ...cbeExpect, currency: 'USD' } }, { body: CBE, now: NOW });
  assert.equal(bad.outcome, 'mismatch');
  bad = await rc.check({ provider: 'cbe', reference: 'fHCxExampleRcpt01', expect: cbeExpect }, { body: CBE.replace('"ETB"', '"ETB", "status": "REVERSED"'), now: NOW });
  assert.equal(bad.outcome, 'mismatch');
});

test('CBE: unknown token, changed format, legacy FT references', async () => {
  let r = await rc.check({ provider: 'cbe', reference: 'fHCxDoesNotExist99', expect: cbeExpect },
    { fetchImpl: fakeFetch(500, JSON.stringify({ title: 'Internal Server Error', detail: 'Invalid or tampered legacy token' })) });
  assert.equal(r.outcome, 'not_found');
  r = await rc.check({ provider: 'cbe', reference: 'fHCxExampleRcpt01', expect: cbeExpect }, { body: '{"data":{"something":"new"}}' });
  assert.equal(r.outcome, 'unreadable');
  r = await rc.check({ provider: 'cbe', reference: 'FT26333ABC12', expect: cbeExpect }, { fetchImpl: fakeFetch(200, 'never called') });
  assert.equal(r.outcome, 'manual');
  assert.equal(r.transactionId, 'FT26333ABC12');
  assert.equal(r.link, 'https://apps.cbe.com.et:100/?id=FT26333ABC1259876'.replace('59876', '23459876'));
  r = await rc.check({ provider: 'cbe', reference: 'https://mbreciept.cbe.com.et/FT26333ABC12-87654321', expect: {} });
  assert.equal(r.outcome, 'manual');
  assert.equal(r.link, 'https://apps.cbe.com.et:100/?id=FT26333ABC1287654321');
});

test('command-line tool: checks a saved answer offline and reports with exit codes', () => {
  const file = path.join(FIX, 'telebirr-receipt.synthetic.html');
  const run = (args, env = {}) => {
    try {
      return { code: 0, out: execFileSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'check-payment.js'), ...args], { env: { PATH: process.env.PATH, ...env }, encoding: 'utf8' }) };
    } catch (err) { return { code: err.status, out: String(err.stdout) + String(err.stderr) }; }
  };
  let r = run(['telebirr', 'CK12AB34CD', '--amount', '1000', '--name', 'Tigist Alemu', '--account', '0911004321', '--from-file', file, '--max-age', '100000']);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /VERIFIED/);
  r = run(['telebirr', 'CK12AB34CD', '--amount', '5000', '--from-file', file, '--max-age', '100000'], { TELEBIRR_RECEIVER_NAME: 'Tigist Alemu' });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /MISMATCH/);
  r = run(['telebirr', 'CK12AB34CD', '--amount', '1000', '--from-file', file]);
  assert.equal(r.code, 3, 'refuses to run without the receiver to compare with');
  r = run(['telebirr', 'CK12AB34CD', '--amount', '1000', '--name', 'Tigist Alemu', '--from-file', file, '--json', '--max-age', '100000']);
  assert.equal(JSON.parse(r.out).outcome, 'verified');
  assert.equal(run(['bank', 'x']).code, 3);
});
