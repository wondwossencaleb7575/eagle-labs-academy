'use strict';
// Real-browser checks (Playwright + Chromium): every page at phone, tablet and desktop widths renders without
// horizontal scrolling, without console errors (which includes Content-Security-Policy violations), with one <h1>
// and with alt text on every image. Also checks keyboard use of the mobile menu.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('../helpers');

let chromium;
try { ({ chromium } = require('playwright')); } catch { chromium = null; }
if (!chromium) {
  test('browser checks (skipped: install Playwright to run them, see docs/TESTING.md)', { skip: true }, () => {});
  return;
}

let app, browser, studentCookies, adminCookies, instructorCookies, ids = {};

const VIEWPORTS = [{ name: 'phone', width: 375, height: 812 }, { name: 'tablet', width: 820, height: 1180 }, { name: 'desktop', width: 1440, height: 900 }];

before(async () => {
  await h.resetDatabase();
  app = await h.startApp();
  const admin = await h.staff(app.base, ['admin'], { name: 'Ada Admin' });
  const instructor = await h.staff(app.base, ['instructor'], { name: 'Ian Instructor' });
  const student = await h.registerStudent(app.base, { name: 'Sara Student' });
  const { cohortId, courseId } = await h.createOpenCohort({ capacity: 12, name: 'March 2027 intake' });
  await h.db.query(`insert into academy.cohort_schedule_slots (cohort_id, weekday, start_time, end_time) values ($1, 1, '18:00', '20:00'), ($1, 3, '18:00', '20:00')`, [cohortId]);
  await h.db.query(`insert into academy.cohort_instructors (cohort_id, user_id) values ($1, $2)`, [cohortId, instructor.id]);
  const plan = await h.db.one(`select id from academy.course_price_plans where course_id = $1`, [courseId]);
  const res = await student.browser.post('/en/courses/python-programming/apply', { cohort_id: cohortId, price_plan_id: plan.id, motivation: 'I want to automate reports at my office.' });
  ids = { cohortId, courseId, applicationId: res.location.split('/').pop(), studentId: student.id };
  const toCookies = b => [...b.jar].map(([name, value]) => ({ name, value, url: app.base }));
  studentCookies = toCookies(student.browser);
  adminCookies = toCookies(admin.browser);
  instructorCookies = toCookies(instructor.browser);
  browser = await chromium.launch();
});
after(async () => { await browser?.close(); await app.close(); await h.db.close(); });

async function check(page, path) {
  const errors = [];
  page.removeAllListeners('console');
  page.removeAllListeners('pageerror');
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', e => errors.push(e.message));
  const res = await page.goto(app.base + path, { waitUntil: 'networkidle' });
  assert.ok(res.status() < 400, `${path} -> ${res.status()}`);
  const facts = await page.evaluate(() => ({
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    h1: document.querySelectorAll('h1').length,
    imgNoAlt: [...document.images].filter(i => !i.hasAttribute('alt')).map(i => i.src),
    lang: document.documentElement.lang,
  }));
  assert.ok(facts.overflow <= 1, `${path}: page scrolls sideways by ${facts.overflow}px`);
  assert.equal(facts.h1, 1, `${path}: expected exactly one <h1>`);
  assert.deepEqual(facts.imgNoAlt, [], `${path}: images without alt`);
  assert.deepEqual(errors, [], `${path}: console errors`);
  return facts;
}

const PUBLIC = ['/en', '/am', '/en/about', '/en/courses', '/am/courses', '/en/courses/python-programming', '/am/courses/ai-mastery',
  '/en/courses/vip-web-development', '/en/faq', '/en/contact', '/en/login', '/en/register', '/en/forgot-password', '/en/privacy', '/am/terms'];

for (const vp of VIEWPORTS) {
  test(`public pages at ${vp.name} width`, async () => {
    const ctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height } });
    const page = await ctx.newPage();
    for (const p of PUBLIC) await check(page, p);
    assert.equal((await check(page, '/am')).lang, 'am');
    await ctx.close();
  });

  test(`student pages at ${vp.name} width`, async () => {
    const ctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height } });
    await ctx.addCookies(studentCookies);
    const page = await ctx.newPage();
    for (const p of ['/en/dashboard', '/am/dashboard', `/en/applications/${ids.applicationId}`, '/en/account', `/en/courses/python-programming/apply?cohort=${ids.cohortId}`]) await check(page, p);
    await ctx.close();
  });

  test(`instructor and admin pages at ${vp.name} width`, async () => {
    const ctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height } });
    await ctx.addCookies(instructorCookies);
    const page = await ctx.newPage();
    for (const p of ['/en/teach', '/en/teach/profile']) await check(page, p);
    await ctx.clearCookies();
    await ctx.addCookies(adminCookies);
    for (const p of ['/en/admin', '/en/admin/applications', `/en/admin/applications/${ids.applicationId}`, '/en/admin/courses', `/en/admin/courses/${ids.courseId}`,
      '/en/admin/courses/new', '/en/admin/cohorts', `/en/admin/cohorts/${ids.cohortId}`, '/en/admin/cohorts/new', '/en/admin/categories', '/en/admin/users',
      `/en/admin/users/${ids.studentId}`, '/en/admin/faqs', '/en/admin/faqs/new', '/en/admin/pages/privacy', '/en/admin/messages', '/en/admin/audit', '/am/admin']) {
      await check(page, p);
    }
    await ctx.close();
  });
}

test('mobile menu works with the keyboard and closes with Escape', async () => {
  const ctx = await browser.newContext({ viewport: { width: 375, height: 812 } });
  const page = await ctx.newPage();
  await page.goto(app.base + '/en', { waitUntil: 'networkidle' });
  const btn = page.locator('[data-menu-toggle]');
  assert.equal(await btn.getAttribute('aria-expanded'), 'false');
  await btn.focus();
  await page.keyboard.press('Enter');
  assert.equal(await btn.getAttribute('aria-expanded'), 'true');
  assert.ok(await page.locator('#mobile-nav').isVisible());
  await page.keyboard.press('Escape');
  assert.equal(await btn.getAttribute('aria-expanded'), 'false');
  assert.ok(!(await page.locator('#mobile-nav').isVisible()));
  await ctx.close();
});

test('FAQ answers open with the keyboard and the confirm dialog guards withdrawals', async () => {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.addCookies(studentCookies);
  const page = await ctx.newPage();
  await page.goto(app.base + '/en/faq', { waitUntil: 'networkidle' });
  const first = page.locator('.faq details').first();
  await first.locator('summary').focus();
  await page.keyboard.press('Enter');
  assert.equal(await first.getAttribute('open'), '');

  await page.goto(app.base + `/en/applications/${ids.applicationId}`, { waitUntil: 'networkidle' });
  await page.locator('button[data-confirm]').click();
  assert.ok(await page.locator('#confirm-dialog').isVisible(), 'confirmation dialog shown');
  await page.locator('#confirm-dialog button[value="cancel"]').click();
  const stillSubmitted = await h.db.one(`select status from academy.enrollments where id = $1`, [ids.applicationId]);
  assert.equal(stillSubmitted.status, 'submitted', 'cancelling the dialog does nothing');
  await ctx.close();
});
