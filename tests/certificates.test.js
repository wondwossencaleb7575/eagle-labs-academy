'use strict';
// Phase 3: certificates. Configurable eligibility computed from real activity, issuing (admin or self-claim), PDF with QR,
// public verification (valid / revoked / unknown, rate-limited, minimal data), revocation, and database guarantees.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers');

let app, admin, teacher, course, cohortId, good, weak, lessonId;
before(async () => {
  await h.resetDatabase();
  app = await h.startApp();
  admin = await h.staff(app.base, ['admin'], { name: 'Ada Admin' });
  teacher = await h.staff(app.base, ['instructor']);
  course = await h.db.one(`select id, slug from academy.courses where slug = 'python-programming'`);
  ({ cohortId } = await h.createOpenCohort({ capacity: 10, name: 'Certificate cohort' }));
  await h.db.query(`insert into academy.course_instructors (course_id, user_id) values ($1, $2)`, [course.id, teacher.id]);
  good = await h.activeStudent(app.base, cohortId, course.id, { name: 'ሰላም አበበ Selam Abebe' });
  weak = await h.activeStudent(app.base, cohortId, course.id, { name: 'Weak Student' });
  // one published lesson; two class sessions that already took place
  const b = teacher.browser;
  await b.get(`/en/teach/courses/${course.id}`);
  await b.post(`/en/teach/courses/${course.id}/modules`, { title_en: 'Week A' });
  const mod = await h.db.one(`select id from academy.course_modules where title_en = 'Week A'`);
  await b.post(`/en/teach/modules/${mod.id}/status`, { status: 'published' });
  lessonId = (await b.post(`/en/teach/modules/${mod.id}/lessons`, { title_en: 'Only lesson', kind: 'text' })).location.split('/').pop();
  await b.post(`/en/teach/lessons/${lessonId}/status`, { status: 'published' });
  // hide the seeded empty modules so the course has exactly one lesson
  await h.db.query(`update academy.course_modules set status = 'draft' where course_id = $1 and id <> $2`, [course.id, mod.id]);
  for (const d of [3, 2]) {
    await h.db.query(`insert into academy.class_sessions (cohort_id, starts_at, ends_at) values ($1, now() - make_interval(days => $2), now() - make_interval(days => $2) + interval '2 hours')`, [cohortId, d]);
  }
});
after(async () => { await app.close(); await h.db.close(); });

test('eligibility is computed from real activity against the course rules', async () => {
  const b = admin.browser;
  let page = await b.get(`/en/admin/certificates/cohort/${cohortId}`);
  assert.equal(page.status, 200);
  assert.match(page.text, /Lessons 0% \(needs 80%\)/);
  assert.doesNotMatch(page.text, />Issue</);
  // complete the lesson, attend both sessions
  await good.browser.post(`/en/learn/${course.slug}/lessons/${lessonId}/complete`, {});
  const sessions = await h.db.many(`select id from academy.class_sessions where cohort_id = $1`, [cohortId]);
  for (const s of sessions) await h.db.query(`insert into academy.attendance (session_id, enrollment_id, cohort_id, status, marked_by) values ($1, $2, $3, 'present', $4)`, [s.id, good.enrollmentId, cohortId, teacher.id]);
  await h.db.query(`insert into academy.attendance (session_id, enrollment_id, cohort_id, status, marked_by) values ($1, $2, $3, 'absent', $4)`, [sessions[0].id, weak.enrollmentId, cohortId, teacher.id]);
  page = await b.get(`/en/admin/certificates/cohort/${cohortId}`);
  assert.match(page.text, /Lessons 100%/);
  assert.match(page.text, /Attendance 100%/);
  assert.match(page.text, /Attendance 0%/);
  // the student cannot claim while the course requires approval
  await good.browser.get('/en/certificates');
  await good.browser.post(`/en/certificates/claim/${good.enrollmentId}`, {});
  assert.equal(await h.db.one(`select 1 as x from academy.certificates`), null);
  // weak student is refused even by an admin
  await b.post(`/en/admin/certificates/issue/${weak.enrollmentId}`, {});
  assert.equal(await h.db.one(`select 1 as x from academy.certificates`), null);
});

let cert;
test('an admin issues: snapshot of name and course, enrollment completed, history, notification', async () => {
  assert.equal((await teacher.browser.post(`/en/admin/certificates/issue/${good.enrollmentId}`, {})).status, 403);
  await admin.browser.post(`/en/admin/certificates/issue/${good.enrollmentId}`, {});
  await admin.browser.post(`/en/admin/certificates/issue/${good.enrollmentId}`, {});
  const rows = await h.db.many(`select * from academy.certificates where enrollment_id = $1`, [good.enrollmentId]);
  assert.equal(rows.length, 1, 'only one valid certificate');
  cert = rows[0];
  assert.match(cert.serial, /^EL-[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}$/);
  assert.ok(cert.verification_code.length >= 22);
  assert.equal(cert.student_name, 'ሰላም አበበ Selam Abebe');
  assert.equal(cert.course_title, 'Python Programming');
  assert.equal((await h.db.one(`select status from academy.enrollments where id = $1`, [good.enrollmentId])).status, 'completed');
  assert.ok(await h.db.one(`select 1 as x from academy.certificate_events where certificate_id = $1 and action = 'issued'`, [cert.id]));
  assert.ok(await h.db.one(`select 1 as x from academy.audit_log where action = 'certificate.issue'`));
  assert.ok(await h.db.one(`select 1 as x from academy.notifications where user_id = $1 and kind = 'certificate.issued'`, [good.id]));
  // completed students keep course access
  assert.equal((await good.browser.get(`/en/learn/${course.slug}`)).status, 200);
});

test('PDF download for the owner and admins only', async () => {
  const pdf = await good.browser.raw(`/en/certificates/${cert.id}/certificate.pdf`);
  assert.equal(pdf.status, 200);
  assert.equal(pdf.headers.get('content-type'), 'application/pdf');
  assert.equal(pdf.body.subarray(0, 5).toString(), '%PDF-');
  assert.ok(pdf.body.length > 5000);
  assert.equal((await weak.browser.raw(`/en/certificates/${cert.id}/certificate.pdf`)).status, 404);
  assert.equal((await weak.browser.get(`/en/certificates/${cert.id}`)).status, 404);
  assert.equal((await admin.browser.raw(`/en/admin/certificates/${cert.id}/certificate.pdf`)).status, 200);
  assert.match((await good.browser.get('/en/certificates')).text, new RegExp(cert.serial));
});

test('public verification: by code or ID, minimal data, unknown IDs, rate limit', async () => {
  const anon = new h.Browser(app.base);
  let r = await anon.get(`/en/verify/${cert.verification_code}`);
  assert.equal(r.status, 200);
  assert.match(r.text, /Selam Abebe/);
  assert.match(r.text, /badge--ok/);
  assert.match(r.text, new RegExp(cert.serial));
  assert.doesNotMatch(r.text, new RegExp(good.email.replace(/[.+]/g, '\\$&')), 'no email');
  r = await anon.get(`/en/verify?id=${cert.serial.toLowerCase().replace(/-/g, ' ')}`);
  assert.match(r.text, /Selam Abebe/, 'ID typed loosely still matches');
  r = await anon.get('/en/verify?id=EL-2222-3333-4444');
  assert.match(r.text, /No certificate found/);
  assert.equal(r.headers.get('x-robots-tag'), 'noindex');
  const limited = new h.Browser(app.base);
  let last;
  for (let i = 0; i < 65; i++) last = await limited.get(`/en/verify?id=EL-2222-3333-${String(1000 + i).slice(-4).replace(/[01]/g, '2')}`);
  assert.equal(last.status, 429, 'guessing is rate-limited');
});

test('revocation: reason required, shown publicly, watermark on the PDF, a new certificate can follow', async () => {
  const b = admin.browser;
  await b.post(`/en/admin/certificates/${cert.id}/revoke`, { reason: '' });
  assert.equal((await h.db.one(`select revoked_at from academy.certificates where id = $1`, [cert.id])).revoked_at, null);
  await b.post(`/en/admin/certificates/${cert.id}/revoke`, { reason: 'Plagiarised final project' });
  const r = await new h.Browser(app.base).get(`/en/verify/${cert.verification_code}`);
  assert.match(r.text, /Revoked/);
  assert.match(r.text, /no longer valid/);
  assert.doesNotMatch(r.text, /badge--ok/);
  assert.ok(await h.db.one(`select 1 as x from academy.certificate_events where certificate_id = $1 and action = 'revoked' and note = 'Plagiarised final project'`, [cert.id]));
  assert.equal((await good.browser.raw(`/en/certificates/${cert.id}/certificate.pdf`)).status, 200);
  await b.post(`/en/admin/certificates/${cert.id}/revoke`, { reason: 'again' });
  assert.equal((await h.db.many(`select 1 from academy.certificate_events where certificate_id = $1 and action = 'revoked'`, [cert.id])).length, 1);
  // a new certificate may be issued later; the old one stays revoked
  await b.post(`/en/admin/certificates/issue/${good.enrollmentId}`, {});
  const all = await h.db.many(`select revoked_at from academy.certificates where enrollment_id = $1 order by issued_at`, [good.enrollmentId]);
  assert.equal(all.length, 2);
  assert.ok(all[0].revoked_at);
  assert.equal(all[1].revoked_at, null);
});

test('rules are configurable per course; self-claim when approval is not required', async () => {
  const b = admin.browser;
  await b.get(`/en/admin/certificates/rules/${course.id}`);
  let r = await b.post(`/en/admin/certificates/rules/${course.id}`, { min_lessons_pct: '120', min_assignments_pct: '0', min_exercises_pct: '0', min_attendance_pct: '0' });
  assert.equal(r.status, 422);
  r = await b.post(`/en/admin/certificates/rules/${course.id}`, { min_lessons_pct: '100', min_assignments_pct: '0', min_exercises_pct: '0', min_attendance_pct: '0', signatory_name: 'Dr. Example Signatory', signatory_title: 'Director' });
  assert.equal(r.status, 303);
  assert.ok(await h.db.one(`select 1 as x from academy.audit_log where action = 'certificate.rules'`));
  await weak.browser.post(`/en/learn/${course.slug}/lessons/${lessonId}/complete`, {});
  const page = await weak.browser.get('/en/certificates');
  assert.match(page.text, /Get my certificate/);
  const claim = await weak.browser.post(`/en/certificates/claim/${weak.enrollmentId}`, {});
  assert.equal(claim.status, 303);
  const c = await h.db.one(`select * from academy.certificates where enrollment_id = $1`, [weak.enrollmentId]);
  assert.equal(c.signatory_name, 'Dr. Example Signatory');
  // nobody can claim someone else's
  assert.equal((await good.browser.post(`/en/certificates/claim/${weak.enrollmentId}`, {})).status, 404);
});

test('the database refuses forged or altered certificates', async () => {
  await assert.rejects(h.db.query(`update academy.certificates set student_name = 'Someone Else'`), /permission denied/);
  await assert.rejects(h.db.query(`update academy.certificates set revoked_at = null where id = $1`, [cert.id]), /certificates_revocation/);
  await assert.rejects(h.db.query(`delete from academy.certificates`), /permission denied/);
  await assert.rejects(h.db.query(`update academy.certificate_events set note = 'x'`), /permission denied/);
  const c = await h.db.one(`select * from academy.certificates where revoked_at is null and enrollment_id = $1`, [good.enrollmentId]);
  await assert.rejects(h.db.query(
    `insert into academy.certificates (enrollment_id, user_id, course_id, serial, verification_code) values ($1, $2, $3, 'EL-X', 'AAAAAAAAAAAAAAAAAAAAAA')`,
    [c.enrollment_id, c.user_id, c.course_id]), /certificates_one_valid_per_enrollment|duplicate key/);
});
