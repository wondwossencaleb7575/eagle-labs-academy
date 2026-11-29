'use strict';
// Real-browser checks (Playwright + Chromium) for the Phase 3 pages at phone and desktop widths: no sideways scrolling,
// no console errors (CSP violations included), exactly one <h1>.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('../helpers');

let chromium;
try { ({ chromium } = require('playwright')); } catch { chromium = null; }
if (!chromium) {
  test('business browser checks (skipped: install Playwright, see docs/TESTING.md)', { skip: true }, () => {});
  return;
}

let app, browser, seed;
const VIEWPORTS = [{ name: 'phone', width: 375, height: 812 }, { name: 'desktop', width: 1440, height: 900 }];

before(async () => {
  await h.resetDatabase();
  app = await h.startApp();
  seed = await h.seedBusiness(app.base);
  browser = await chromium.launch();
});
after(async () => { await browser?.close(); await app.close(); await h.db.close(); });

async function open(who, viewport) {
  const ctx = await browser.newContext({ viewport, extraHTTPHeaders: who ? { 'x-forwarded-for': who.browser.ip } : {} });
  if (who) await ctx.addCookies([...who.browser.jar].map(([name, value]) => ({ name, value, url: app.base })));
  return ctx;
}
async function check(page, path) {
  const errors = [];
  page.removeAllListeners('console'); page.removeAllListeners('pageerror');
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', e => errors.push(e.message));
  const res = await page.goto(app.base + path, { waitUntil: 'networkidle' });
  assert.ok(res.status() < 400, `${path} -> ${res.status()}`);
  const f = await page.evaluate(() => ({ overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth, h1: document.querySelectorAll('h1').length }));
  assert.ok(f.overflow <= 1, `${path}: scrolls sideways by ${f.overflow}px`);
  assert.equal(f.h1, 1, `${path}: expected one <h1>`);
  assert.deepEqual(errors, [], `${path}: console errors`);
}

const studentPaths = () => [`/en/applications/${seed.ids.enrollment}`, '/en/payments', `/en/payments/${seed.ids.approvedPayment}`, '/en/certificates', `/en/certificates/${seed.ids.certificate}`, '/en/account', '/am/certificates'];
const payerPaths = () => [`/en/applications/${seed.ids.payerEnrollment}`, `/en/payments/${seed.ids.pendingPayment}`];
const adminPaths = () => ['/en/admin', '/en/admin/payments', `/en/admin/payments/${seed.ids.pendingPayment}`, `/en/admin/payments/${seed.ids.approvedPayment}`,
  '/en/admin/payment-methods', '/en/admin/payment-methods/new', '/en/admin/settings?group=payments', '/en/admin/settings?group=academy', '/en/admin/certificates',
  `/en/admin/certificates/cohort/${seed.ids.cohort}`, `/en/admin/certificates/rules/${seed.ids.course}`, `/en/admin/certificates/${seed.ids.certificate}`,
  '/en/admin/analytics', '/en/admin/emails', '/en/admin/audit', `/en/admin/applications/${seed.ids.payerEnrollment}`, '/am/admin/analytics'];

for (const vp of VIEWPORTS) {
  test(`student payment and certificate pages at ${vp.name} width`, async () => {
    for (const [who, paths] of [[seed.student, studentPaths()], [seed.payer, payerPaths()]]) {
      const ctx = await open(who, vp);
      const page = await ctx.newPage();
      for (const p of paths) await check(page, p);
      await ctx.close();
    }
  });
  test(`admin business pages at ${vp.name} width`, { timeout: 120000 }, async () => {
    const ctx = await open(seed.admin, vp);
    const page = await ctx.newPage();
    for (const p of adminPaths()) await check(page, p);
    await ctx.close();
  });
  test(`public certificate verification at ${vp.name} width`, async () => {
    const ctx = await open(null, vp);
    const page = await ctx.newPage();
    await check(page, `/en/verify/${seed.ids.verificationCode}`);
    await check(page, '/en/verify?id=EL-2222-3333-4444');
    await check(page, '/am/verify');
    await ctx.close();
  });
}
