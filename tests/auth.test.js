'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers');

let app;
before(async () => { await h.resetDatabase(); app = await h.startApp(); });
after(async () => { await app.close(); await h.db.close(); });

test('registration creates a student account, signs in and sends a verification email', async () => {
  const b = new h.Browser(app.base);
  const email = h.uniqueEmail('reg');
  await b.get('/en/register');
  const res = await b.post('/en/register', { full_name: 'Abebe Kebede', email, phone: '+251 911 234 567', password: h.PASSWORD, password_confirm: h.PASSWORD, accept_terms: 'yes' });
  assert.equal(res.status, 303);
  assert.equal(res.location, '/en/dashboard');
  const user = await h.db.one(`select id, phone, email_verified_at from academy.users where email = $1`, [email]);
  assert.ok(user);
  assert.equal(user.phone, '+251911234567');
  assert.equal(user.email_verified_at, null);
  const roles = (await h.db.many(`select role from academy.user_roles where user_id = $1`, [user.id])).map(r => r.role);
  assert.deepEqual(roles, ['student']);
  const dash = await b.get('/en/dashboard');
  assert.equal(dash.status, 200);
  assert.match(dash.text, /Abebe/);
  assert.ok(h.lastMailTo(email), 'verification email sent');
});

test('registration ignores any attempt to choose a role', async () => {
  const b = new h.Browser(app.base);
  const email = h.uniqueEmail('sneaky');
  await b.get('/en/register');
  await b.post('/en/register', { full_name: 'Sneaky', email, password: h.PASSWORD, password_confirm: h.PASSWORD, accept_terms: 'yes', role: 'admin', roles: ['admin', 'instructor'] });
  const roles = (await h.db.many(`select r.role from academy.user_roles r join academy.users u on u.id = r.user_id where u.email = $1`, [email])).map(r => r.role);
  assert.deepEqual(roles, ['student']);
  const adminPage = await b.get('/en/admin');
  assert.equal(adminPage.status, 403);
});

test('registration validates input and refuses duplicate emails', async () => {
  const b = new h.Browser(app.base);
  await b.get('/en/register');
  const bad = await b.post('/en/register', { full_name: '', email: 'not-an-email', password: 'short', password_confirm: 'different', accept_terms: '' });
  assert.equal(bad.status, 422);
  assert.match(bad.text, /This field is required/);
  assert.match(bad.text, /Enter a valid email address/);
  assert.match(bad.text, /Use at least 10 characters/);
  assert.match(bad.text, /accept the terms/);

  const { email } = await h.registerStudent(app.base);
  const b2 = new h.Browser(app.base);
  await b2.get('/en/register');
  const dup = await b2.post('/en/register', { full_name: 'Again', email: email.toUpperCase(), password: h.PASSWORD, password_confirm: h.PASSWORD, accept_terms: 'yes' });
  assert.equal(dup.status, 409);
  assert.match(dup.text, /already exists/);
});

test('login, session cookie flags and logout', async () => {
  const { email } = await h.registerStudent(app.base);
  const b = new h.Browser(app.base);
  await b.get('/en/login');
  const wrong = await b.post('/en/login', { email, password: 'Wrong-password-1' });
  assert.equal(wrong.status, 401);
  assert.match(wrong.text, /email or password is not correct/);

  const ok = await b.post('/en/login', { email, password: h.PASSWORD });
  assert.equal(ok.status, 303);
  const setCookie = ok.headers.getSetCookie().find(c => c.startsWith('sid='));
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Lax/);
  assert.equal((await b.get('/en/dashboard')).status, 200);

  const out = await b.post('/en/logout', {});
  assert.equal(out.status, 303);
  const after = await b.get('/en/dashboard');
  assert.equal(after.status, 302);
  assert.match(after.location, /\/en\/login\?next=/);
});

test('unknown emails and wrong passwords get the same answer', async () => {
  const b = new h.Browser(app.base);
  await b.get('/en/login');
  const res = await b.post('/en/login', { email: 'nobody@example.com', password: 'Whatever-123' });
  assert.equal(res.status, 401);
  assert.match(res.text, /email or password is not correct/);
});

test('sign-in only redirects to same-site paths (no open redirect)', async () => {
  const { email } = await h.registerStudent(app.base);
  for (const next of ['https://evil.example/phish', '//evil.example', '/\\evil.example', 'javascript:alert(1)']) {
    const b = new h.Browser(app.base);
    await b.get('/en/login');
    const res = await b.post('/en/login', { email, password: h.PASSWORD, next });
    assert.equal(res.status, 303);
    assert.equal(res.location, '/en/dashboard', `next=${next}`);
  }
  const b = new h.Browser(app.base);
  await b.get('/en/login');
  const res = await b.post('/en/login', { email, password: h.PASSWORD, next: '/en/courses/python-programming' });
  assert.equal(res.location, '/en/courses/python-programming');
});

test('forms without a valid CSRF token are refused', async () => {
  const { email } = await h.registerStudent(app.base);
  const b = new h.Browser(app.base);
  await b.get('/en/login');
  const noToken = await b.request('POST', '/en/login', { form: { email, password: h.PASSWORD }, csrf: false });
  assert.equal(noToken.status, 403);
  const wrongToken = await b.request('POST', '/en/login', { form: { email, password: h.PASSWORD, _csrf: 'x'.repeat(32) } });
  assert.equal(wrongToken.status, 403);
  const crossSite = await b.request('POST', '/en/login', { form: { email, password: h.PASSWORD }, headers: { origin: 'https://evil.example' } });
  assert.equal(crossSite.status, 403);
});

test('email verification link verifies once and only once', async () => {
  const { email, browser } = await h.registerStudent(app.base, { verify: false });
  const link = h.linkIn(h.lastMailTo(email));
  assert.ok(link, 'email contains a link');
  const res = await browser.get(h.pathOf(link));
  assert.equal(res.status, 303);
  const u = await h.db.one(`select email_verified_at from academy.users where email = $1`, [email]);
  assert.ok(u.email_verified_at);
  await browser.get(h.pathOf(link));
  const flash = await browser.get('/en/dashboard');
  assert.match(flash.text, /invalid or has expired/);
});

test('password reset: link by email, single use, signs out other sessions', async () => {
  const { email, browser: oldSession } = await h.registerStudent(app.base);
  const b = new h.Browser(app.base);
  await b.get('/en/forgot-password');
  const res = await b.post('/en/forgot-password', { email });
  assert.equal(res.status, 303);
  const link = h.linkIn(h.lastMailTo(email));
  assert.match(link, /reset-password\?token=/);

  const form = await b.get(h.pathOf(link));
  assert.equal(form.status, 200);
  const token = new URL(link).searchParams.get('token');
  const weak = await b.post('/en/reset-password', { token, password: 'short', password_confirm: 'short' });
  assert.equal(weak.status, 422);
  const done = await b.post('/en/reset-password', { token, password: 'Brand-New-Pass-77', password_confirm: 'Brand-New-Pass-77' });
  assert.equal(done.status, 303);

  assert.equal((await oldSession.get('/en/dashboard')).status, 302, 'old session revoked');
  const reuse = await b.post('/en/reset-password', { token, password: 'Another-Pass-88', password_confirm: 'Another-Pass-88' });
  assert.equal(reuse.status, 410);

  const login = new h.Browser(app.base);
  await login.get('/en/login');
  assert.equal((await login.post('/en/login', { email, password: h.PASSWORD })).status, 401);
  assert.equal((await login.post('/en/login', { email, password: 'Brand-New-Pass-77' })).status, 303);
});

test('forgot-password does not reveal whether an account exists', async () => {
  const b = new h.Browser(app.base);
  await b.get('/en/forgot-password');
  const before = h.outbox.length;
  const res = await b.post('/en/forgot-password', { email: 'nobody-here@example.com' });
  assert.equal(res.status, 303);
  assert.equal(h.outbox.length, before, 'no email for unknown address');
  const page = await b.get('/en/login');
  assert.match(page.text, /If an account exists/);
});

test('repeated wrong passwords are rate-limited per account', async () => {
  const { email } = await h.registerStudent(app.base);
  const b = new h.Browser(app.base);
  await b.get('/en/login');
  let last;
  for (let i = 0; i < 9; i++) last = await b.post('/en/login', { email, password: `Wrong-pass-${i}x` });
  assert.equal(last.status, 429);
  const correct = await b.post('/en/login', { email, password: h.PASSWORD });
  assert.equal(correct.status, 429, 'still locked even with the right password');
});

test('changing the password requires the current one', async () => {
  const { browser } = await h.registerStudent(app.base);
  await browser.get('/en/account');
  const bad = await browser.post('/en/account/password', { current_password: 'Not-my-pass-1', password: 'Next-Password-55', password_confirm: 'Next-Password-55' });
  assert.equal(bad.status, 422);
  assert.match(bad.text, /current password is not correct/);
  const ok = await browser.post('/en/account/password', { current_password: h.PASSWORD, password: 'Next-Password-55', password_confirm: 'Next-Password-55' });
  assert.equal(ok.status, 303);
  assert.equal((await browser.get('/en/dashboard')).status, 200, 'current session kept');
});

test('suspended users are signed out and cannot sign in', async () => {
  const { email, browser, id } = await h.registerStudent(app.base);
  const admin = await h.staff(app.base, ['admin']);
  await admin.browser.get(`/en/admin/users/${id}`);
  const res = await admin.browser.post(`/en/admin/users/${id}/status`, { status: 'suspended' });
  assert.equal(res.status, 303);
  assert.equal((await browser.get('/en/dashboard')).status, 302);
  const b = new h.Browser(app.base);
  await b.get('/en/login');
  const login = await b.post('/en/login', { email, password: h.PASSWORD });
  assert.equal(login.status, 401);
  assert.match(login.text, /suspended/);
});
