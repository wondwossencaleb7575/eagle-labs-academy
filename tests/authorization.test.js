'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers');

let app, student, instructor, admin;
before(async () => {
  await h.resetDatabase();
  app = await h.startApp();
  student = await h.registerStudent(app.base);
  instructor = await h.staff(app.base, ['instructor']);
  admin = await h.staff(app.base, ['admin']);
});
after(async () => { await app.close(); await h.db.close(); });

const ADMIN_PAGES = ['/en/admin', '/en/admin/users', '/en/admin/courses', '/en/admin/courses/new', '/en/admin/cohorts', '/en/admin/cohorts/new',
  '/en/admin/applications', '/en/admin/categories', '/en/admin/faqs', '/en/admin/pages/privacy', '/en/admin/messages', '/en/admin/audit'];

test('signed-out visitors are sent to sign in for every protected page', async () => {
  const b = new h.Browser(app.base);
  for (const p of [...ADMIN_PAGES, '/en/dashboard', '/en/account', '/en/teach']) {
    const res = await b.get(p);
    assert.equal(res.status, 302, p);
    assert.match(res.location, /^\/en\/login\?next=/, p);
  }
});

test('students cannot open administration or instructor pages', async () => {
  for (const p of [...ADMIN_PAGES, '/en/teach']) assert.equal((await student.browser.get(p)).status, 403, p);
});

test('instructors can teach but not administer', async () => {
  assert.equal((await instructor.browser.get('/en/teach')).status, 200);
  assert.equal((await instructor.browser.get('/en/teach/profile')).status, 200);
  for (const p of ADMIN_PAGES) assert.equal((await instructor.browser.get(p)).status, 403, p);
});

test('administrators can open every administration page', async () => {
  for (const p of ADMIN_PAGES) assert.equal((await admin.browser.get(p)).status, 200, p);
});

test('administrative actions are enforced on the server, not just hidden', async () => {
  const course = await h.db.one(`select id from academy.courses where slug = 'python-programming'`);
  const attempts = [
    ['/en/admin/courses/' + course.id + '/status', { status: 'archived' }],
    ['/en/admin/users/' + student.id + '/roles', { role: 'admin', op: 'grant' }],
    ['/en/admin/categories', { slug: 'hack', name_en: 'Hack' }],
    ['/en/admin/cohorts', { course_id: course.id, name: 'x', capacity: 5, enrollment_status: 'open', status: 'planned' }],
  ];
  for (const who of [student, instructor]) {
    for (const [path, form] of attempts) {
      await who.browser.get('/en');
      const res = await who.browser.post(path, form);
      assert.equal(res.status, 403, `${path} as ${who.email}`);
    }
  }
  const after = await h.db.one(`select status from academy.courses where id = $1`, [course.id]);
  assert.equal(after.status, 'published');
  const roles = (await h.db.many(`select role from academy.user_roles where user_id = $1`, [student.id])).map(r => r.role);
  assert.deepEqual(roles, ['student']);
});

test('admins grant and revoke roles; changes are audited', async () => {
  const target = await h.registerStudent(app.base);
  await admin.browser.get(`/en/admin/users/${target.id}`);
  assert.equal((await admin.browser.post(`/en/admin/users/${target.id}/roles`, { role: 'instructor', op: 'grant' })).status, 303);
  assert.equal((await target.browser.get('/en/teach')).status, 200, 'new role takes effect on the next request');
  assert.equal((await admin.browser.post(`/en/admin/users/${target.id}/roles`, { role: 'instructor', op: 'revoke' })).status, 303);
  assert.equal((await target.browser.get('/en/teach')).status, 403);
  const log = await h.db.many(`select action from academy.audit_log where entity_id = $1 order by id`, [target.id]);
  assert.deepEqual(log.map(l => l.action).filter(a => a.startsWith('role.')), ['role.grant', 'role.revoke']);
});

test('an administrator cannot remove their own admin role, and the last admin is protected', async () => {
  await admin.browser.get(`/en/admin/users/${admin.id}`);
  await admin.browser.post(`/en/admin/users/${admin.id}/roles`, { role: 'admin', op: 'revoke' });
  const still = await h.db.one(`select 1 as ok from academy.user_roles where user_id = $1 and role = 'admin'`, [admin.id]);
  assert.ok(still);
  const page = await admin.browser.get(`/en/admin/users/${admin.id}`);
  assert.match(page.text, /cannot do that to your own account/);

  const second = await h.staff(app.base, ['admin']);
  await second.browser.get('/en/admin');
  await second.browser.post(`/en/admin/users/${admin.id}/roles`, { role: 'admin', op: 'revoke' });
  const removed = await h.db.one(`select 1 as ok from academy.user_roles where user_id = $1 and role = 'admin'`, [admin.id]);
  assert.equal(removed, null, 'one admin may remove another while another admin remains');
  await second.browser.post(`/en/admin/users/${second.id}/roles`, { role: 'admin', op: 'revoke' });
  assert.ok(await h.db.one(`select 1 as ok from academy.user_roles where user_id = $1 and role = 'admin'`, [second.id]));
  // restore for later tests
  await h.db.query(`insert into academy.user_roles (user_id, role) values ($1, 'admin') on conflict do nothing`, [admin.id]);
});

test('students only ever see their own applications', async () => {
  const { cohortId } = await h.createOpenCohort({ capacity: 5 });
  const plan = await h.db.one(`select p.id from academy.course_price_plans p join academy.courses c on c.id = p.course_id where c.slug = 'python-programming'`);
  const a = await h.registerStudent(app.base);
  const b = await h.registerStudent(app.base);
  await a.browser.get('/en/courses/python-programming/apply');
  const res = await a.browser.post('/en/courses/python-programming/apply', { cohort_id: cohortId, price_plan_id: plan.id, motivation: 'I want to learn Python properly.' });
  assert.equal(res.status, 303);
  const appId = res.location.split('/').pop();
  assert.equal((await a.browser.get(`/en/applications/${appId}`)).status, 200);
  assert.equal((await b.browser.get(`/en/applications/${appId}`)).status, 404);
  await b.browser.get('/en');
  assert.equal((await b.browser.post(`/en/applications/${appId}/withdraw`, {})).status, 404);
  assert.equal((await h.db.one(`select status from academy.enrollments where id = $1`, [appId])).status, 'submitted');
});

test('security headers are present on every page', async () => {
  const res = await new h.Browser(app.base).get('/en');
  const csp = res.headers.get('content-security-policy');
  assert.match(csp, /default-src 'self'/);
  assert.match(csp, /script-src 'self'/);
  assert.match(csp, /frame-ancestors 'none'/);
  assert.equal(res.headers.get('x-frame-options'), 'DENY');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(res.headers.get('x-powered-by'), null);
  const priv = await student.browser.get('/en/dashboard');
  assert.equal(priv.headers.get('cache-control'), 'no-store');
});

test('health and cron endpoints', async () => {
  const b = new h.Browser(app.base);
  const health = await b.get('/api/health');
  assert.equal(health.status, 200);
  assert.deepEqual(JSON.parse(health.text), { ok: true });
  assert.equal((await b.get('/api/cron/cleanup')).status, 401);
  assert.equal((await b.get('/api/cron/cleanup', { headers: { authorization: 'Bearer wrong' } })).status, 401);
  assert.equal((await b.get('/api/cron/cleanup', { headers: { authorization: 'Bearer test-cron-secret' } })).status, 200);
});
