'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers');

let app, admin, cohortId, courseId, monthly;
before(async () => {
  await h.resetDatabase();
  app = await h.startApp();
  admin = await h.staff(app.base, ['admin']);
  ({ cohortId, courseId } = await h.createOpenCohort({ capacity: 1, name: 'Capacity one' }));
  monthly = await h.db.one(`select id from academy.course_price_plans where course_id = $1 and kind = 'monthly'`, [courseId]);
});
after(async () => { await app.close(); await h.db.close(); });

const apply = (b, extra = {}) => b.browser.post('/en/courses/python-programming/apply', {
  cohort_id: cohortId, price_plan_id: monthly.id, motivation: 'I want to build automation scripts for my work.', preferred_language: 'am', has_laptop: 'yes', ...extra,
});
const statusOf = async id => (await h.db.one(`select status from academy.enrollments where id = $1`, [id])).status;
const act = (id, action, message = '') => admin.browser.post(`/en/admin/applications/${id}/action`, { action, message });

test('the apply link sends signed-out visitors to sign in, then back to the form', async () => {
  const res = await new h.Browser(app.base).get(`/en/courses/python-programming/apply?cohort=${cohortId}`);
  assert.equal(res.status, 302);
  assert.equal(res.location, `/en/login?next=${encodeURIComponent(`/en/courses/python-programming/apply?cohort=${cohortId}`)}`);
});

test('an unverified student must verify their email before applying', async () => {
  const s = await h.registerStudent(app.base, { verify: false });
  const form = await s.browser.get('/en/courses/python-programming/apply');
  assert.match(form.text, /verify your email address before applying/);
  const res = await apply(s);
  assert.equal(res.status, 403);
  assert.equal(await h.db.one(`select 1 as x from academy.enrollments where user_id = $1`, [s.id]), null);
});

test('full workflow: apply, duplicate refused, request info, reply, approve, capacity enforced, reject, withdraw', async () => {
  const a = await h.registerStudent(app.base, { name: 'Student A' });
  const b = await h.registerStudent(app.base, { name: 'Student B' });

  // apply
  await a.browser.get(`/en/courses/python-programming/apply?cohort=${cohortId}`);
  const res = await apply(a, { quoted_amount: '1', status: 'approved' }); // tampered extra fields are ignored
  assert.equal(res.status, 303);
  const idA = res.location.split('/').pop();
  const row = await h.db.one(`select status, quoted_amount, quoted_currency, quoted_months, preferred_language, has_laptop from academy.enrollments where id = $1`, [idA]);
  assert.deepEqual(row, { status: 'submitted', quoted_amount: '1000.00', quoted_currency: 'ETB', quoted_months: 1, preferred_language: 'am', has_laptop: true });
  assert.match(h.lastMailTo('staff@academy.test').subject, /Application/);

  // duplicate
  const dup = await apply(a);
  assert.equal(dup.status, 409);
  assert.match(dup.text, /already have an open application/);

  // a pending application does not consume a seat: B can still apply to a capacity-1 cohort
  const resB = await apply(b);
  assert.equal(resB.status, 303);
  const idB = resB.location.split('/').pop();

  // student sees the status
  assert.match((await a.browser.get('/en/dashboard')).text, /Submitted/);

  // request more information (message required)
  await admin.browser.get(`/en/admin/applications/${idA}`);
  await act(idA, 'request_info', '');
  assert.equal(await statusOf(idA), 'submitted', 'a question needs a message');
  await act(idA, 'request_info', 'Which operating system does your laptop use?');
  assert.equal(await statusOf(idA), 'info_requested');
  assert.match(h.lastMailTo(a.email).subject, /question about your application/);
  const detail = await a.browser.get(`/en/applications/${idA}`);
  assert.match(detail.text, /Which operating system/);

  // student replies -> back to submitted
  assert.equal((await a.browser.post(`/en/applications/${idA}/reply`, { message: 'Windows 11.' })).status, 303);
  assert.equal(await statusOf(idA), 'submitted');

  // approve A: takes the only seat
  await act(idA, 'approve', 'Welcome aboard!');
  assert.equal(await statusOf(idA), 'approved');
  assert.match(h.lastMailTo(a.email).subject, /approved/);
  assert.match(h.lastMailTo(a.email).text, /Welcome aboard!/);

  // approving B now fails: the cohort is full
  await act(idB, 'approve');
  assert.equal(await statusOf(idB), 'submitted');
  assert.match((await admin.browser.get(`/en/admin/applications/${idB}`)).text, /This intake is full/);

  // the public page shows it as full, and new applications are refused
  const page = await new h.Browser(app.base).get('/en/courses/python-programming');
  assert.match(page.text, /No seats left/);
  const c = await h.registerStudent(app.base);
  const full = await apply(c);
  assert.equal(full.status, 409);

  // reject B
  await act(idB, 'reject', 'This intake is full; please apply for the next one.');
  assert.equal(await statusOf(idB), 'rejected');
  assert.match(h.lastMailTo(b.email).text, /next one/);
  // a rejected application cannot be approved afterwards
  await act(idB, 'approve');
  assert.equal(await statusOf(idB), 'rejected');

  // approval does not grant course access: status is "approved", never "active", until payment (Phase 3)
  assert.equal(await statusOf(idA), 'approved');

  // A withdraws -> seat released; withdrawn applications allow a fresh application
  assert.equal((await a.browser.post(`/en/applications/${idA}/withdraw`, {})).status, 303);
  assert.equal(await statusOf(idA), 'withdrawn');
  const again = await apply(a);
  assert.equal(again.status, 303, 'can re-apply after withdrawing');

  // full history is kept
  const events = await h.db.many(`select from_status, to_status from academy.enrollment_events where enrollment_id = $1 order by id`, [idA]);
  assert.deepEqual(events.map(e => `${e.from_status || ''}>${e.to_status}`),
    ['>submitted', 'submitted>info_requested', 'info_requested>submitted', 'submitted>approved', 'approved>withdrawn']);
  const audits = await h.db.many(`select action from academy.audit_log where entity_type = 'enrollment' and entity_id = $1 order by id`, [idA]);
  assert.deepEqual(audits.map(x => x.action), ['enrollment.request_info', 'enrollment.approve']);
});

test('the database itself prevents duplicate open applications', async () => {
  const s = await h.registerStudent(app.base);
  const { cohortId: cid, courseId: crs } = await h.createOpenCohort({ capacity: 10, name: 'DB constraint' });
  await h.db.query(`insert into academy.enrollments (user_id, cohort_id, course_id) values ($1, $2, $3)`, [s.id, cid, crs]);
  await assert.rejects(
    h.db.query(`insert into academy.enrollments (user_id, cohort_id, course_id) values ($1, $2, $3)`, [s.id, cid, crs]),
    err => err.code === '23505');
  // course_id must match the cohort's course
  const other = await h.db.one(`select id from academy.courses where slug = 'ai-mastery'`);
  const s2 = await h.registerStudent(app.base);
  await assert.rejects(
    h.db.query(`insert into academy.enrollments (user_id, cohort_id, course_id) values ($1, $2, $3)`, [s2.id, cid, other.id]),
    err => err.code === '23503');
});

test('simultaneous approvals cannot overfill a cohort', async () => {
  const { cohortId: cid } = await h.createOpenCohort({ capacity: 1, name: 'Race' });
  const ids = [];
  for (let i = 0; i < 4; i++) {
    const s = await h.registerStudent(app.base);
    const r = await s.browser.post('/en/courses/python-programming/apply', { cohort_id: cid, price_plan_id: monthly.id, motivation: 'Racing to the only seat.' });
    ids.push(r.location.split('/').pop());
  }
  const admins = await Promise.all([0, 1, 2, 3].map(() => h.staff(app.base, ['admin'])));
  await Promise.all(ids.map((id, i) => admins[i].browser.post(`/en/admin/applications/${id}/action`, { action: 'approve', message: '' })));
  const approved = await h.db.one(`select count(*)::int as n from academy.enrollments where cohort_id = $1 and status = 'approved'`, [cid]);
  assert.equal(approved.n, 1);
});

test('closed, past-deadline and draft-course cohorts refuse applications', async () => {
  const s = await h.registerStudent(app.base);
  const { cohortId: closed } = await h.createOpenCohort({ capacity: 5, name: 'Closed' });
  await h.db.query(`update academy.cohorts set enrollment_status = 'closed' where id = $1`, [closed]);
  const r1 = await s.browser.post('/en/courses/python-programming/apply', { cohort_id: closed, price_plan_id: monthly.id, motivation: 'Trying a closed intake.' });
  assert.equal(r1.status, 409);

  const { cohortId: late } = await h.createOpenCohort({ capacity: 5, name: 'Late' });
  await h.db.query(`update academy.cohorts set enrollment_deadline = current_date - 1 where id = $1`, [late]);
  const r2 = await s.browser.post('/en/courses/python-programming/apply', { cohort_id: late, price_plan_id: monthly.id, motivation: 'Trying after the deadline.' });
  assert.equal(r2.status, 409);

  const { cohortId: draft } = await h.createOpenCohort({ slug: 'vip-web-development', capacity: 5, name: 'Draft course' });
  await h.db.query(`update academy.courses set status = 'draft' where slug = 'vip-web-development'`);
  const r3 = await s.browser.post('/en/courses/vip-web-development/apply', { cohort_id: draft, motivation: 'Trying a draft course.' });
  assert.equal(r3.status, 404);
  await h.db.query(`update academy.courses set status = 'published' where slug = 'vip-web-development'`);
});

test('a price plan from another course is refused; prices always come from the server', async () => {
  const s = await h.registerStudent(app.base);
  const { cohortId: cid } = await h.createOpenCohort({ capacity: 5, name: 'Plans' });
  const aiPlan = await h.db.one(`select p.id from academy.course_price_plans p join academy.courses c on c.id = p.course_id where c.slug = 'ai-mastery' and p.kind = 'full_course'`);
  const r = await s.browser.post('/en/courses/python-programming/apply', { cohort_id: cid, price_plan_id: aiPlan.id, motivation: 'Trying a cheaper plan.' });
  assert.equal(r.status, 400);
  assert.equal(await h.db.one(`select 1 as x from academy.enrollments where user_id = $1`, [s.id]), null);
});

test('admin dashboard figures come from the database', async () => {
  const counts = await h.db.one(`select
    (select count(*) from academy.users)::int as users,
    (select count(*) from academy.enrollments where status = 'submitted')::int as pending`);
  const page = await admin.browser.get('/en/admin');
  assert.equal(page.status, 200);
  assert.match(page.text, new RegExp(`Registered users</span><span class="stat__value">${counts.users}<`));
  assert.match(page.text, new RegExp(`Pending applications</span><span class="stat__value">${counts.pending}<`));
});

test('cohort capacity cannot be reduced below the seats already taken', async () => {
  const { cohortId: cid, courseId: crs } = await h.createOpenCohort({ capacity: 3, name: 'Shrink' });
  const s = await h.registerStudent(app.base);
  const r = await s.browser.post('/en/courses/python-programming/apply', { cohort_id: cid, price_plan_id: monthly.id, motivation: 'Getting a seat first.' });
  await act(r.location.split('/').pop(), 'approve');
  const res = await admin.browser.post(`/en/admin/cohorts/${cid}`, { course_id: crs, name: 'Shrink', capacity: '0', enrollment_status: 'open', status: 'planned' });
  assert.equal(res.status, 422);
  const res2 = await admin.browser.post(`/en/admin/cohorts/${cid}`, { course_id: crs, name: 'Shrink', capacity: '1', enrollment_status: 'open', status: 'planned' });
  assert.equal(res2.status, 303);
  const res3 = await admin.browser.post(`/en/admin/cohorts/${cid}`, { course_id: crs, name: 'Shrink', capacity: '1', enrollment_status: 'open', status: 'planned', slot_day: ['9'] });
  assert.equal(res3.status, 422);
});
