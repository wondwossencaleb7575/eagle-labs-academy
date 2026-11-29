'use strict';
// Phase 2: activation, course access, content builder, lesson completion, resources and secure files,
// assignments with versions and grading, announcements and notifications.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers');

let app, admin, teacher, otherTeacher, course, cohortId, student, outsider, pending;
const PDF = Buffer.from('%PDF-1.4\n1 0 obj << >> endobj\ntrailer << >>\n%%EOF\n');

before(async () => {
  await h.resetDatabase();
  app = await h.startApp();
  admin = await h.staff(app.base, ['admin'], { name: 'Ada Admin' });
  teacher = await h.staff(app.base, ['instructor'], { name: 'Tigist Teacher' });
  otherTeacher = await h.staff(app.base, ['instructor'], { name: 'Other Teacher' });
  course = await h.db.one(`select id, slug from academy.courses where slug = 'python-programming'`);
  ({ cohortId } = await h.createOpenCohort({ capacity: 10, name: 'Learning cohort' }));
  await h.db.query(`insert into academy.course_instructors (course_id, user_id) values ($1, $2)`, [course.id, teacher.id]);
  await h.db.query(`insert into academy.cohort_instructors (cohort_id, user_id) values ($1, $2)`, [cohortId, teacher.id]);
  student = await h.activeStudent(app.base, cohortId, course.id, { name: 'Selam Student' });
  outsider = await h.registerStudent(app.base, { name: 'Out Sider' });
  pending = await h.registerStudent(app.base, { name: 'Pending Person' });
  await h.db.query(`insert into academy.enrollments (user_id, cohort_id, course_id, status) values ($1, $2, $3, 'approved')`, [pending.id, cohortId, course.id]);
});
after(async () => { await app.close(); await h.db.close(); });

const learn = p => `/en/learn/${course.slug}${p}`;

test('activation: an admin records the payment received, the student gets access, a receipt is issued', async () => {
  const s = await h.registerStudent(app.base, { name: 'Paying Student' });
  const e = await h.db.one(`insert into academy.enrollments (user_id, cohort_id, course_id, status, quoted_amount, quoted_currency, quoted_months)
    values ($1, $2, $3, 'submitted', 1000, 'ETB', 1) returning id`, [s.id, cohortId, course.id]);
  await admin.browser.get(`/en/admin/applications/${e.id}`);
  await admin.browser.post(`/en/admin/applications/${e.id}/record-payment`, { amount: '1000', method: 'k:cash' });
  assert.equal((await h.db.one(`select status from academy.enrollments where id = $1`, [e.id])).status, 'submitted', 'cannot pay before approval');
  assert.equal(await h.db.one(`select 1 as x from academy.payments where enrollment_id = $1`, [e.id]), null);
  await admin.browser.post(`/en/admin/applications/${e.id}/action`, { action: 'approve', message: '' });
  assert.equal((await s.browser.get(learn(''))).status, 403, 'approved is not enough');
  const res = await admin.browser.post(`/en/admin/applications/${e.id}/record-payment`, { amount: '1000', method: 'k:cash', reference: 'R-77' });
  assert.equal(res.status, 303);
  assert.equal((await h.db.one(`select status from academy.enrollments where id = $1`, [e.id])).status, 'active');
  const pay = await h.db.one(`select p.amount, p.method, p.status, p.provider_reference, p.verified_by, r.number from academy.payments p
    join academy.receipts r on r.payment_id = p.id where p.enrollment_id = $1`, [e.id]);
  assert.deepEqual({ ...pay, number: pay.number.slice(0, 3) }, { amount: '1000.00', method: 'cash', status: 'approved', provider_reference: 'R-77', verified_by: admin.id, number: 'EL-' });
  assert.ok(await h.db.one(`select 1 as x from academy.notifications where user_id = $1 and kind = 'enrollment.active' and link like '%/learn/python-programming'`, [s.id]));
  assert.equal((await s.browser.get(learn(''))).status, 200);
});

test('course access is enforced on the server', async () => {
  assert.equal((await student.browser.get(learn(''))).status, 200);
  assert.equal((await pending.browser.get(learn(''))).status, 403, 'approved but not active');
  assert.equal((await outsider.browser.get(learn(''))).status, 403);
  assert.equal((await otherTeacher.browser.get(learn(''))).status, 403, 'an instructor of another course');
  const preview = await teacher.browser.get(learn(''));
  assert.equal(preview.status, 200);
  assert.match(preview.text, /Preview mode/);
  const anon = await new h.Browser(app.base).get(learn(''));
  assert.equal(anon.status, 302);
  assert.match(anon.location, /\/en\/login/);
  const mine = await student.browser.get('/en/learn');
  assert.match(mine.text, /Python Programming/);
  assert.doesNotMatch((await outsider.browser.get('/en/learn')).text, /Python Programming/);
});

let moduleId, lessonA, lessonB;
test('content builder: modules and lessons, drafts stay hidden, reordering, safe formatting', async () => {
  const b = teacher.browser;
  await b.get(`/en/teach/courses/${course.id}`);
  assert.equal((await b.post(`/en/teach/courses/${course.id}/modules`, { title_en: 'Phase 2 Week' })).status, 303);
  moduleId = (await h.db.one(`select id from academy.course_modules where course_id = $1 and title_en = 'Phase 2 Week'`, [course.id])).id;
  const r1 = await b.post(`/en/teach/modules/${moduleId}/lessons`, { title_en: 'Variables', kind: 'text' });
  lessonA = r1.location.split('/').pop();
  const r2 = await b.post(`/en/teach/modules/${moduleId}/lessons`, { title_en: 'Loops', kind: 'text' });
  lessonB = r2.location.split('/').pop();
  const save = await b.post(`/en/teach/lessons/${lessonA}`, {
    module_id: moduleId, kind: 'text', title_en: 'Variables', body_en: '# Names\n\nUse **names**. <script>alert(1)</script>\n\n```python\nx = 1\n```',
    objectives_en: 'Create variables\nPrint them', video_url: 'https://youtu.be/dQw4w9WgXcQ',
  });
  assert.equal(save.status, 303, save.text.slice(0, 300));

  // Unpublished: hidden from students
  assert.equal((await student.browser.get(learn(`/lessons/${lessonA}`))).status, 404);
  await b.post(`/en/teach/lessons/${lessonA}/status`, { status: 'published' });
  assert.equal((await student.browser.get(learn(`/lessons/${lessonA}`))).status, 404, 'module is still a draft');
  await b.post(`/en/teach/modules/${moduleId}/status`, { status: 'published' });
  const page = await student.browser.get(learn(`/lessons/${lessonA}`));
  assert.equal(page.status, 200);
  assert.match(page.text, /<h2>Names<\/h2>/);
  assert.match(page.text, /<strong>names<\/strong>/);
  assert.doesNotMatch(page.text, /<script>alert\(1\)<\/script>/);
  assert.match(page.text, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(page.text, /youtube-nocookie\.com\/embed\/dQw4w9WgXcQ/);
  assert.equal((await student.browser.get(learn(`/lessons/${lessonB}`))).status, 404, 'lesson B is still a draft');

  // Reordering
  await b.post(`/en/teach/lessons/${lessonB}/move`, { direction: 'up' });
  const order = await h.db.many(`select id from academy.lessons where module_id = $1 order by position`, [moduleId]);
  assert.deepEqual(order.map(o => o.id), [lessonB, lessonA]);
  await b.post(`/en/teach/lessons/${lessonB}/move`, { direction: 'down' });

  // Someone who does not teach the course cannot build it
  await otherTeacher.browser.get('/en/teach');
  assert.equal((await otherTeacher.browser.get(`/en/teach/courses/${course.id}`)).status, 403);
  assert.equal((await otherTeacher.browser.post(`/en/teach/lessons/${lessonA}/status`, { status: 'draft' })).status, 403);
  assert.equal((await student.browser.post(`/en/teach/courses/${course.id}/modules`, { title_en: 'Hack' })).status, 403);
});

test('lesson completion is explicit, idempotent and drives progress', async () => {
  const b = student.browser;
  await b.get(learn(`/lessons/${lessonA}`));
  let p = await h.db.many(`select * from academy.lesson_progress where enrollment_id = $1`, [student.enrollmentId]);
  assert.equal(p.length, 0, 'opening a lesson does not complete it');
  assert.equal((await b.post(learn(`/lessons/${lessonA}/complete`), {})).status, 303);
  assert.equal((await b.post(learn(`/lessons/${lessonA}/complete`), {})).status, 303);
  p = await h.db.many(`select * from academy.lesson_progress where enrollment_id = $1`, [student.enrollmentId]);
  assert.equal(p.length, 1, 'no duplicate completion');
  const home = await b.get(learn(''));
  assert.match(home.text, /1 of 1 lessons completed/);
  assert.match((await b.get('/en/dashboard')).text, /100%/);
  // revisit and un-complete
  assert.equal((await b.get(learn(`/lessons/${lessonA}`))).status, 200);
  await b.post(learn(`/lessons/${lessonA}/incomplete`), {});
  assert.match((await b.get(learn(''))).text, /0 of 1 lessons completed/);
  // a lesson with progress cannot be deleted
  await b.post(learn(`/lessons/${lessonA}/complete`), {});
  await teacher.browser.post(`/en/teach/lessons/${lessonA}/delete`, {});
  assert.ok(await h.db.one(`select 1 as x from academy.lessons where id = $1`, [lessonA]));
  // pending students cannot complete anything
  assert.equal((await pending.browser.post(learn(`/lessons/${lessonA}/complete`), {})).status, 403);
});

test('resources: content-checked uploads, private downloads, drafts and staff-only files stay hidden', async () => {
  const b = teacher.browser;
  const up = await b.upload(`/en/teach/resources/lesson/${lessonA}`, { title: 'Cheat sheet', kind: 'file', visibility: 'enrolled' }, [{ field: 'file', name: 'cheat.pdf', content: PDF, type: 'application/pdf' }]);
  assert.equal(up.status, 303, up.text.replace(/<[^>]+>/g,' ').replace(/\s+/g,' ').slice(0, 600));
  const r = await h.db.one(`select * from academy.materials where lesson_id = $1 and title = 'Cheat sheet'`, [lessonA]);
  assert.equal(r.mime_type, 'application/pdf');
  // a fake PDF (wrong content) and a script are refused
  await b.upload(`/en/teach/resources/lesson/${lessonA}`, { title: 'Fake', kind: 'file' }, [{ field: 'file', name: 'fake.pdf', content: '<html>not a pdf</html>' }]);
  await b.upload(`/en/teach/resources/lesson/${lessonA}`, { title: 'Exe', kind: 'file' }, [{ field: 'file', name: 'tool.exe', content: 'MZ\u0090' }]);
  assert.equal((await h.db.one(`select count(*)::int as n from academy.materials where lesson_id = $1`, [lessonA])).n, 1);
  // an HTML file is stored but always delivered as plain-text download
  await b.upload(`/en/teach/resources/lesson/${lessonA}`, { title: 'Page', kind: 'file' }, [{ field: 'file', name: 'page.html', content: '<script>alert(1)</script>' }]);
  const html = await h.db.one(`select id from academy.materials where title = 'Page'`);

  const dl = await student.browser.raw(`/en/files/${r.id}`);
  assert.equal(dl.status, 200);
  assert.equal(dl.headers.get('content-type'), 'application/pdf');
  assert.match(dl.headers.get('content-security-policy'), /sandbox/);
  assert.ok(dl.body.equals(PDF));
  const hd = await student.browser.raw(`/en/files/${html.id}`);
  assert.match(hd.headers.get('content-type'), /^text\/plain/);
  assert.match(hd.headers.get('content-disposition'), /^attachment/);

  assert.equal((await outsider.browser.raw(`/en/files/${r.id}`)).status, 404);
  assert.equal((await pending.browser.raw(`/en/files/${r.id}`)).status, 404);
  await b.post(`/en/teach/resources/item/${r.id}/status`, { status: 'draft' });
  assert.equal((await student.browser.raw(`/en/files/${r.id}`)).status, 404, 'draft resource');
  assert.equal((await b.raw(`/en/files/${r.id}`)).status, 200, 'staff still see drafts');
  await b.post(`/en/teach/resources/item/${r.id}/status`, { status: 'published' });
  await b.upload(`/en/teach/resources/lesson/${lessonA}`, { title: 'Answer key', kind: 'file', visibility: 'instructors' }, [{ field: 'file', name: 'key.pdf', content: PDF }]);
  const key = await h.db.one(`select id from academy.materials where title = 'Answer key'`);
  assert.equal((await student.browser.raw(`/en/files/${key.id}`)).status, 404, 'staff-only file');
  const lib = await student.browser.get(learn('/resources'));
  assert.match(lib.text, /Cheat sheet/);
  assert.doesNotMatch(lib.text, /Answer key/);
  // links
  await b.upload(`/en/teach/resources/course/${course.id}`, { title: 'Python docs', kind: 'link', url: 'https://docs.python.org/3/' }, []);
  assert.match((await student.browser.get(learn('/resources'))).text, /Python docs/);
  await b.upload(`/en/teach/resources/course/${course.id}`, { title: 'Bad link', kind: 'link', url: 'javascript:alert(1)' }, []);
  assert.equal(await h.db.one(`select 1 as x from academy.materials where title = 'Bad link'`), null);
});

let assignmentId;
test('assignments: versions, files, review, revision, grading and audit', async () => {
  const b = teacher.browser;
  const created = await b.post(`/en/teach/courses/${course.id}/assignments`, {
    title_en: 'Calculator', submission_type: 'mixed', max_score: '20', max_files: '2', max_file_mb: '2', allow_resubmission: 'on', allow_late: 'on',
    instructions_en: 'Build a **calculator**.', allowed_extensions: ['pdf', 'py'],
  });
  assert.equal(created.status, 303, created.text.slice(0, 300));
  assignmentId = created.location.split('/').pop();
  assert.equal((await student.browser.get(learn(`/assignments/${assignmentId}`))).status, 404, 'draft assignment');
  await b.post(`/en/teach/assignments/${assignmentId}/deadlines`, { [`due_date_${cohortId}`]: '2030-01-10', [`due_time_${cohortId}`]: '18:00' });
  const due = await h.db.one(`select due_at from academy.assignment_deadlines where assignment_id = $1`, [assignmentId]);
  assert.equal(new Date(due.due_at).toISOString(), '2030-01-10T15:00:00.000Z', '18:00 Addis Ababa time');
  await b.post(`/en/teach/assignments/${assignmentId}/status`, { status: 'published' });
  const n = await h.db.one(`select title, link from academy.notifications where user_id = $1 and kind = 'assignment.new'`, [student.id]);
  assert.match(n.title, /Calculator/);

  const s = student.browser;
  assert.equal((await s.get(learn(`/assignments/${assignmentId}`))).status, 200);
  const sub1 = await s.upload(learn(`/assignments/${assignmentId}/submit`), { text_body: 'My first try', code_body: 'print(1+1)' }, [{ field: 'files', name: 'calc.py', content: 'print(2)\n' }]);
  assert.equal(sub1.status, 303);
  let sub = await h.db.one(`select * from academy.submissions where assignment_id = $1 and enrollment_id = $2`, [assignmentId, student.enrollmentId]);
  assert.equal(sub.version, 1);
  assert.equal(sub.status, 'submitted');
  assert.equal(sub.is_late, false);
  // a disallowed type is refused and nothing changes
  await s.upload(learn(`/assignments/${assignmentId}/submit`), { text_body: 'Second' }, [{ field: 'files', name: 'notes.docx', content: 'PK\u0003\u0004xx' }]);
  assert.equal((await h.db.one(`select version from academy.submissions where id = $1`, [sub.id])).version, 1);
  // resubmission keeps history
  await s.upload(learn(`/assignments/${assignmentId}/submit`), { text_body: 'Second try' }, [{ field: 'files', name: 'report.pdf', content: PDF }]);
  sub = await h.db.one(`select * from academy.submissions where id = $1`, [sub.id]);
  assert.equal(sub.version, 2);
  assert.equal((await h.db.one(`select count(*)::int as n from academy.submission_versions where submission_id = $1`, [sub.id])).n, 2);
  assert.equal((await h.db.one(`select count(*)::int as n from academy.submission_files where submission_id = $1`, [sub.id])).n, 2);
  assert.ok((await h.db.one(`select 1 as x from academy.notifications where user_id = $1 and kind = 'submission.new'`, [teacher.id])));

  // privacy of files
  const file = await h.db.one(`select id from academy.submission_files where submission_id = $1 order by version limit 1`, [sub.id]);
  assert.equal((await s.raw(`/en/submission-files/${file.id}`)).status, 200);
  assert.equal((await outsider.browser.raw(`/en/submission-files/${file.id}`)).status, 404);
  assert.equal((await otherTeacher.browser.raw(`/en/submission-files/${file.id}`)).status, 404);
  assert.equal((await b.raw(`/en/submission-files/${file.id}`)).status, 200);

  // only teachers of the cohort can review
  assert.equal((await otherTeacher.browser.get(`/en/teach/submissions/${sub.id}`)).status, 404);
  assert.equal((await otherTeacher.browser.post(`/en/teach/submissions/${sub.id}/review`, { action: 'grade', score: '20' })).status, 404);
  assert.equal((await student.browser.post(`/en/teach/submissions/${sub.id}/review`, { action: 'grade', score: '20' })).status, 403);

  // under review -> locked for the student
  await b.post(`/en/teach/submissions/${sub.id}/review`, { action: 'mark_under_review' });
  await s.upload(learn(`/assignments/${assignmentId}/submit`), { text_body: 'Sneaky edit' }, []);
  assert.equal((await h.db.one(`select version from academy.submissions where id = $1`, [sub.id])).version, 2);
  // revision requested -> student may resubmit
  await b.post(`/en/teach/submissions/${sub.id}/review`, { action: 'request_revision', feedback: '' });
  assert.equal((await h.db.one(`select status from academy.submissions where id = $1`, [sub.id])).status, 'under_review', 'feedback required');
  await b.post(`/en/teach/submissions/${sub.id}/review`, { action: 'request_revision', feedback: 'Handle division by zero.' });
  assert.match((await s.get(learn(`/assignments/${assignmentId}`))).text, /Handle division by zero/);
  await s.upload(learn(`/assignments/${assignmentId}/submit`), { text_body: 'Fixed it' }, []);
  assert.equal((await h.db.one(`select version, status from academy.submissions where id = $1`, [sub.id])).version, 3);
  // grading: score bounds, then grade
  await b.post(`/en/teach/submissions/${sub.id}/review`, { action: 'grade', score: '25', feedback: 'Too many points' });
  assert.equal((await h.db.one(`select status from academy.submissions where id = $1`, [sub.id])).status, 'submitted');
  await b.post(`/en/teach/submissions/${sub.id}/review`, { action: 'grade', score: '18', feedback: 'Great work.' });
  const page = await s.get(learn(`/assignments/${assignmentId}`));
  assert.match(page.text, /Great work\./);
  assert.match(page.text, /18<span class="xsmall subtle">\/20/);
  const hist = await h.db.many(`select action from academy.grade_history where submission_id = $1 order by id`, [sub.id]);
  assert.deepEqual(hist.map(x => x.action), ['under_review', 'revision_requested', 'graded']);
  assert.ok(await h.db.one(`select 1 as x from academy.audit_log where action = 'submission.grade' and entity_id = $1`, [sub.id]));
  assert.ok(await h.db.one(`select 1 as x from academy.notifications where user_id = $1 and kind = 'grade.published'`, [student.id]));
  // graded -> locked
  await s.upload(learn(`/assignments/${assignmentId}/submit`), { text_body: 'After grade' }, []);
  assert.equal((await h.db.one(`select version from academy.submissions where id = $1`, [sub.id])).version, 3);
});

test('deadlines: late work is flagged, or refused when not allowed', async () => {
  const b = teacher.browser;
  const late = await b.post(`/en/teach/courses/${course.id}/assignments`, { title_en: 'Strict', submission_type: 'text', max_score: '10', max_files: '0', max_file_mb: '1' });
  const id = late.location.split('/').pop();
  await b.post(`/en/teach/assignments/${id}/deadlines`, { [`due_date_${cohortId}`]: '2020-01-01', [`due_time_${cohortId}`]: '12:00' });
  await b.post(`/en/teach/assignments/${id}/status`, { status: 'published' });
  await student.browser.upload(learn(`/assignments/${id}/submit`), { text_body: 'Too late' }, []);
  assert.equal(await h.db.one(`select 1 as x from academy.submissions where assignment_id = $1`, [id]), null, 'late work refused');
  await b.post(`/en/teach/assignments/${id}`, { title_en: 'Strict', submission_type: 'text', max_score: '10', max_files: '0', max_file_mb: '1', allow_late: 'on' });
  await student.browser.upload(learn(`/assignments/${id}/submit`), { text_body: 'Late but accepted' }, []);
  assert.equal((await h.db.one(`select is_late from academy.submissions where assignment_id = $1`, [id])).is_late, true);
  // an assignment with submissions cannot be deleted
  await b.post(`/en/teach/assignments/${id}/delete`, {});
  assert.ok(await h.db.one(`select 1 as x from academy.assignments where id = $1`, [id]));
});

test('announcements reach the right students; notification centre read states', async () => {
  const other = await h.createOpenCohort({ capacity: 5, name: 'Other cohort' });
  const otherStudent = await h.activeStudent(app.base, other.cohortId, course.id);
  const b = teacher.browser;
  await b.get('/en/teach/announcements');
  const res = await b.post('/en/teach/announcements', { scope: 'cohort', target: cohortId, title: 'Bring your laptop', body: 'Tomorrow we **code**.' });
  assert.equal(res.status, 303);
  assert.ok(await h.db.one(`select 1 as x from academy.notifications where user_id = $1 and title = 'Bring your laptop'`, [student.id]));
  assert.equal(await h.db.one(`select 1 as x from academy.notifications where user_id = $1 and title = 'Bring your laptop'`, [otherStudent.id]), null);
  assert.match((await student.browser.get(learn(''))).text, /Bring your laptop/);
  assert.doesNotMatch((await otherStudent.browser.get(learn(''))).text, /Bring your laptop/);
  // only admins may address everyone
  await b.post('/en/teach/announcements', { scope: 'global', title: 'Everyone!', body: 'Hello all' });
  assert.equal(await h.db.one(`select 1 as x from academy.announcements where title = 'Everyone!'`), null);
  // an instructor cannot announce to a cohort they do not teach
  await otherTeacher.browser.get('/en/teach/announcements');
  await otherTeacher.browser.post('/en/teach/announcements', { scope: 'cohort', target: cohortId, title: 'Not mine', body: 'x' });
  assert.equal(await h.db.one(`select 1 as x from academy.announcements where title = 'Not mine'`), null);

  const list = await student.browser.get('/en/notifications');
  assert.match(list.text, /notice--unread/);
  const n = await h.db.one(`select id from academy.notifications where user_id = $1 and title = 'Bring your laptop'`, [student.id]);
  const open = await student.browser.get(`/en/notifications/${n.id}/open`);
  assert.equal(open.status, 302);
  assert.equal(open.location, '/en/learn/python-programming');
  assert.ok((await h.db.one(`select read_at from academy.notifications where id = $1`, [n.id])).read_at);
  assert.equal((await outsider.browser.get(`/en/notifications/${n.id}/open`)).status, 404, 'someone else\'s notification');
  await student.browser.post('/en/notifications/read-all', {});
  assert.equal((await h.db.one(`select count(*)::int as n from academy.notifications where user_id = $1 and read_at is null`, [student.id])).n, 0);
});

test('daily cron sends one deadline reminder per student and assignment', async () => {
  const b = teacher.browser;
  const r = await b.post(`/en/teach/courses/${course.id}/assignments`, { title_en: 'Due tomorrow', submission_type: 'text', max_score: '5', max_files: '0', max_file_mb: '1' });
  const id = r.location.split('/').pop();
  const tomorrow = new Date(Date.now() + 24 * 3600e3 + 3 * 3600e3).toISOString().slice(0, 10);
  await b.post(`/en/teach/assignments/${id}/deadlines`, { [`due_date_${cohortId}`]: tomorrow, [`due_time_${cohortId}`]: '12:00' });
  await b.post(`/en/teach/assignments/${id}/status`, { status: 'published' });
  const cron = new h.Browser(app.base);
  for (let i = 0; i < 2; i++) assert.equal((await cron.get('/api/cron/cleanup', { headers: { authorization: 'Bearer test-cron-secret' } })).status, 200);
  const rows = await h.db.many(`select id from academy.notifications where user_id = $1 and kind = 'deadline.reminder' and title like '%Due tomorrow%'`, [student.id]);
  assert.equal(rows.length, 1);
});

test('file uploads are CSRF-protected like every other form', async () => {
  const b = student.browser;
  const url = `${app.base}${learn(`/assignments/${assignmentId}/submit`)}`;
  const send = async (fields, headers = {}) => {
    const fd = new FormData();
    for (const [k, v] of Object.entries(fields)) fd.append(k, v);
    fd.append('files', new Blob(['print(1)']), 'x.py');
    return (await fetch(url, { method: 'POST', body: fd, redirect: 'manual', headers: { cookie: b.cookieHeader(), 'x-forwarded-for': b.ip, ...headers } })).status;
  };
  assert.equal(await send({ text_body: 'no token' }), 403);
  assert.equal(await send({ text_body: 'wrong', _csrf: 'x'.repeat(32) }), 403);
  assert.equal(await send({ text_body: 'cross-site', _csrf: b.csrf }, { origin: 'https://evil.example' }), 403);
  // a multipart body sent to a route that does not take files is parsed, CSRF-checked and its files ignored
  assert.equal(await (async () => {
    const fd = new FormData(); fd.append('text_body', 'x');
    return (await fetch(`${app.base}${learn(`/lessons/${lessonA}/complete`)}`, { method: 'POST', body: fd, redirect: 'manual', headers: { cookie: b.cookieHeader(), 'x-forwarded-for': b.ip } })).status;
  })(), 403);
});
