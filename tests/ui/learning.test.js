'use strict';
// Real-browser checks for the learning platform (Playwright + Chromium): Phase 2 pages at phone and desktop widths render
// without sideways scrolling or console errors (CSP violations included), and the Python playground really runs code
// in the browser sandbox, enforces its time limit and cannot reach the network.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('../helpers');

let chromium;
try { ({ chromium } = require('playwright')); } catch { chromium = null; }
if (!chromium) {
  test('learning browser checks (skipped: install Playwright, see docs/TESTING.md)', { skip: true }, () => {});
  return;
}

let app, browser, seed, cookies = {};
const VIEWPORTS = [{ name: 'phone', width: 375, height: 812 }, { name: 'desktop', width: 1440, height: 900 }];

before(async () => {
  await h.resetDatabase();
  app = await h.startApp();
  seed = await h.seedLearning(app.base);
  for (const role of ['admin', 'teacher', 'student']) cookies[role] = [...seed[role].browser.jar].map(([name, value]) => ({ name, value, url: app.base }));
  browser = await chromium.launch();
});
after(async () => { await browser?.close(); await app.close(); await h.db.close(); });

async function open(role, viewport) {
  const ctx = await browser.newContext({ viewport, extraHTTPHeaders: { 'x-forwarded-for': seed[role].browser.ip } });
  await ctx.addCookies(cookies[role]);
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

const studentPaths = () => {
  const { slug, lesson, assignment, exercise } = seed.ids;
  return ['/en/dashboard', '/en/learn', `/en/learn/${slug}`, `/en/learn/${slug}/lessons/${lesson}`, `/en/learn/${slug}/assignments/${assignment}`,
    `/en/learn/${slug}/exercises/${exercise}`, `/en/learn/${slug}/classes`, `/en/learn/${slug}/resources`, '/en/notifications', '/am/learn/' + slug];
};
const teacherPaths = () => {
  const { course, cohort, session, submission, lesson, exercise, assignment } = seed.ids;
  return ['/en/teach', '/en/teach/schedule', `/en/teach/cohorts/${cohort}`, `/en/teach/sessions/${session}`, `/en/teach/submissions/${submission}`,
    `/en/teach/courses/${course}`, `/en/teach/lessons/${lesson}`, `/en/teach/assignments/${assignment}`, `/en/teach/exercises/${exercise}`, '/en/teach/announcements'];
};

for (const vp of VIEWPORTS) {
  test(`student learning pages at ${vp.name} width`, async () => {
    const ctx = await open('student', vp);
    const page = await ctx.newPage();
    for (const p of studentPaths()) await check(page, p);
    await ctx.close();
  });
  test(`teaching pages at ${vp.name} width`, async () => {
    const ctx = await open('teacher', vp);
    const page = await ctx.newPage();
    for (const p of teacherPaths()) await check(page, p);
    await check(page, '/en/admin/learning').catch(() => {}); // instructors are refused here; checked for admins below
    await ctx.close();
  });
}

test('admin learning oversight renders', async () => {
  const ctx = await open('admin', VIEWPORTS[1]);
  const page = await ctx.newPage();
  await check(page, '/en/admin/learning');
  await ctx.close();
});

test('Python playground: runs code in the browser, reads input, stops infinite loops, has no network', { timeout: 120000 }, async () => {
  const ctx = await open('student', VIEWPORTS[1]);
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  await page.goto(`${app.base}/en/playground`, { waitUntil: 'networkidle' });
  const ws = page.locator('[data-workspace]').first();
  const setCode = code => page.evaluate(c => {
    const root = document.querySelector('[data-workspace]');
    const ta = root.querySelector('[data-code]');
    if (ta.eagleEditor) ta.eagleEditor.setValue(c); else ta.value = c;
  }, code);
  const runAndRead = async () => {
    await ws.locator('[data-run]').click();
    await page.waitForFunction(() => { const s = document.querySelector('[data-workspace] [data-status]'); return s && ['ready', 'error'].includes(s.getAttribute('data-state')) && !document.querySelector('[data-workspace] [data-run]').disabled; }, null, { timeout: 90000 });
    return ws.locator('[data-output]').innerText();
  };
  await page.waitForSelector('[data-workspace] .cm-editor', { timeout: 10000 });
  await setCode('name = input()\nprint("Selam,", name)\nprint(sum(range(10)))');
  await ws.locator('[data-stdin]').fill('Abebe');
  const out = await runAndRead();
  assert.match(out, /Selam, Abebe/);
  assert.match(out, /45/);

  await setCode(['import js', 'names = ["fetch", "XMLHttpRequest", "WebSocket", "Worker", "EventSource"]',
    'print("present:", [n for n in names if getattr(js, n, None) is not None])',
    'try:', '    js.fetch("/en/account")', '    print("FETCH WORKED")', 'except Exception as e:', '    print("blocked:", type(e).__name__)',
    'from pyodide.http import open_url', 'try:', '    open_url("/en/account")', '    print("OPEN_URL WORKED")', 'except Exception as e:', '    print("blocked:", type(e).__name__)'].join('\n'));
  const net = await runAndRead();
  assert.match(net, /present: \[\]/, 'network APIs removed inside the worker');
  assert.doesNotMatch(net, /WORKED/);
  assert.equal((net.match(/blocked:/g) || []).length, 2, net);

  await setCode('while True:\n    pass');
  const t0 = Date.now();
  const loopOut = await runAndRead();
  assert.ok(Date.now() - t0 < 30000, 'infinite loop stopped');
  assert.match(loopOut, /time|limit|stopped|ተቋርጧል/i);

  await setCode('print("still alive")');
  assert.match(await runAndRead(), /still alive/, 'a fresh worker runs after the timeout');
  assert.deepEqual(errors, []);
  await ctx.close();
});
