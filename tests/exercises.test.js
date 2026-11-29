'use strict';
// Phase 2: exercises (every question type), attempt limits, answer secrecy, manual review, code verification through an
// external runner (faked here: the fake NEVER executes code), and live classes with attendance.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const h = require('./helpers');

let app, teacher, otherTeacher, course, cohortId, student, student2, outsider, moduleId, exLessonId;

before(async () => {
  await h.resetDatabase();
  app = await h.startApp();
  teacher = await h.staff(app.base, ['instructor'], { name: 'Tigist Teacher' });
  otherTeacher = await h.staff(app.base, ['instructor'], { name: 'Other Teacher' });
  course = await h.db.one(`select id, slug from academy.courses where slug = 'python-programming'`);
  ({ cohortId } = await h.createOpenCohort({ capacity: 10, name: 'Exercise cohort' }));
  await h.db.query(`insert into academy.course_instructors (course_id, user_id) values ($1, $2)`, [course.id, teacher.id]);
  await h.db.query(`insert into academy.cohort_instructors (cohort_id, user_id) values ($1, $2)`, [cohortId, teacher.id]);
  student = await h.activeStudent(app.base, cohortId, course.id, { name: 'Selam Student' });
  student2 = await h.activeStudent(app.base, cohortId, course.id, { name: 'Abebe Student' });
  outsider = await h.registerStudent(app.base);
  const b = teacher.browser;
  await b.get(`/en/teach/courses/${course.id}`);
  await b.post(`/en/teach/courses/${course.id}/modules`, { title_en: 'Practice week' });
  moduleId = (await h.db.one(`select id from academy.course_modules where course_id = $1 and title_en = 'Practice week'`, [course.id])).id;
  await b.post(`/en/teach/modules/${moduleId}/status`, { status: 'published' });
  exLessonId = (await b.post(`/en/teach/modules/${moduleId}/lessons`, { title_en: 'Quiz lesson', kind: 'exercise' })).location.split('/').pop();
  await b.post(`/en/teach/lessons/${exLessonId}/status`, { status: 'published' });
});
after(async () => { delete process.env.CODE_RUNNER_URL; await app.close(); await h.db.close(); });

const learn = p => `/en/learn/${course.slug}${p}`;
async function newExercise(fields) {
  const r = await teacher.browser.post(`/en/teach/courses/${course.id}/exercises`, { mode: 'practice', reveal_answers: 'after_each_attempt', ...fields });
  assert.equal(r.status, 303, r.text.slice(0, 300));
  return r.location.split('/').pop();
}
async function addQuestion(xid, fields) {
  const r = await teacher.browser.post(`/en/teach/exercises/${xid}/questions`, { points: '1', ...fields });
  assert.equal(r.status, 303, r.text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').slice(0, 400));
}
const questions = xid => h.db.many(`select * from academy.exercise_questions where exercise_id = $1 order by position`, [xid]);

let quizId;
test('auto-graded question types, hidden answer key, attempt limit, completion gate', async () => {
  quizId = await newExercise({ title_en: 'Python basics quiz', max_attempts: '2', reveal_answers: 'after_final_attempt', lesson_id: exLessonId });
  assert.equal((await teacher.browser.post(`/en/teach/exercises/${quizId}/status`, { status: 'published' })).status, 303);
  assert.equal((await h.db.one(`select status from academy.exercises where id = $1`, [quizId])).status, 'draft', 'cannot publish with no questions');

  await addQuestion(quizId, { type: 'single_choice', prompt_en: 'Which prints text?', choices: 'input()\n* print()\nlen()' });
  await addQuestion(quizId, { type: 'multiple_choice', prompt_en: 'Which are numbers?', choices: '* int\n* float\nstr', points: '2' });
  await addQuestion(quizId, { type: 'true_false', prompt_en: 'Python is case-sensitive.', correct_tf: 'true' });
  await addQuestion(quizId, { type: 'short_answer', prompt_en: 'Keyword to define a function?', accepted: 'def' });
  await addQuestion(quizId, { type: 'matching', prompt_en: 'Match types', pairs: '5 = int\n"hi" = str', points: '2' });
  await addQuestion(quizId, { type: 'ordering', prompt_en: 'Order the steps', order_items: 'Write code\nRun it\nRead the output' });
  // invalid question definitions are refused
  await teacher.browser.post(`/en/teach/exercises/${quizId}/questions`, { type: 'single_choice', prompt_en: 'Bad', choices: '* a\n* b', points: '1' });
  await teacher.browser.post(`/en/teach/exercises/${quizId}/questions`, { type: 'matching', prompt_en: 'Bad', pairs: 'only one = pair', points: '1' });
  const qs = await questions(quizId);
  assert.equal(qs.length, 6);
  await teacher.browser.post(`/en/teach/exercises/${quizId}/status`, { status: 'published' });
  assert.equal((await h.db.one(`select status from academy.exercises where id = $1`, [quizId])).status, 'published');
  assert.equal((await otherTeacher.browser.post(`/en/teach/exercises/${quizId}/status`, { status: 'draft' })).status, 403);

  // the lesson cannot be completed until the exercise is attempted
  await student.browser.get(learn(`/lessons/${exLessonId}`));
  await student.browser.post(learn(`/lessons/${exLessonId}/complete`), {});
  assert.equal(await h.db.one(`select 1 as x from academy.lesson_progress where enrollment_id = $1 and lesson_id = $2`, [student.enrollmentId, exLessonId]), null);

  const page = await student.browser.get(learn(`/exercises/${quizId}`));
  assert.equal(page.status, 200);
  assert.doesNotMatch(page.text, /"correct"|"accepted"|"pairs"/, 'no answer key in the page');
  assert.doesNotMatch(page.text, /badge--ok|answer-key/);
  assert.equal((await outsider.browser.get(learn(`/exercises/${quizId}`))).status, 403);

  const [sc, mc, tf, sa, ma, or] = qs;
  const perfect = {
    [`q_${sc.id}`]: 'o2', [`q_${mc.id}`]: ['o1', 'o2'], [`q_${tf.id}`]: 'true', [`q_${sa.id}`]: '  DEF ',
    [`q_${ma.id}_l1`]: 'r1', [`q_${ma.id}_l2`]: 'r2', [`q_${or.id}_s1`]: '1', [`q_${or.id}_s2`]: '2', [`q_${or.id}_s3`]: '3',
  };
  const wrong = { [`q_${sc.id}`]: 'o1', [`q_${mc.id}`]: ['o1'], [`q_${tf.id}`]: 'false', [`q_${sa.id}`]: 'function',
    [`q_${ma.id}_l1`]: 'r1', [`q_${ma.id}_l2`]: 'r1', [`q_${or.id}_s1`]: '3', [`q_${or.id}_s2`]: '2', [`q_${or.id}_s3`]: '1' };
  // a forged score field is ignored: grading happens on the server only
  assert.equal((await student.browser.post(learn(`/exercises/${quizId}/attempt`), { ...wrong, score: '100' })).status, 303);
  let a = await h.db.one(`select * from academy.exercise_attempts where enrollment_id = $1 order by attempt_no desc limit 1`, [student.enrollmentId]);
  assert.equal(a.status, 'graded');
  assert.equal(Number(a.score), 1, 'half of the matching question (1 of 2 pairs, 2 points)');
  assert.equal(Number(a.max_score), 8);
  assert.doesNotMatch((await student.browser.get(learn(`/exercises/${quizId}`))).text, /badge--ok|answer-key/, 'not revealed before the final attempt');

  await student.browser.post(learn(`/exercises/${quizId}/attempt`), perfect);
  a = await h.db.one(`select * from academy.exercise_attempts where enrollment_id = $1 order by attempt_no desc limit 1`, [student.enrollmentId]);
  assert.equal(a.attempt_no, 2);
  assert.equal(Number(a.score), 8);
  assert.match((await student.browser.get(learn(`/exercises/${quizId}`))).text, /answer-key/, 'revealed after the final attempt');
  // limit reached
  await student.browser.post(learn(`/exercises/${quizId}/attempt`), perfect);
  assert.equal((await h.db.one(`select count(*)::int as n from academy.exercise_attempts where enrollment_id = $1`, [student.enrollmentId])).n, 2);
  // two submits at the same time cannot exceed the limit either
  await Promise.all([1, 2, 3].map(() => student2.browser.post(learn(`/exercises/${quizId}/attempt`), perfect)));
  assert.equal((await h.db.one(`select count(*)::int as n from academy.exercise_attempts where enrollment_id = $1`, [student2.enrollmentId])).n, 2);

  // now the lesson can be completed
  await student.browser.post(learn(`/lessons/${exLessonId}/complete`), {});
  assert.ok(await h.db.one(`select 1 as x from academy.lesson_progress where enrollment_id = $1 and lesson_id = $2`, [student.enrollmentId, exLessonId]));
  // questions cannot be deleted once students have attempted the exercise
  await teacher.browser.post(`/en/teach/exercises/${quizId}/questions/${sc.id}/delete`, {});
  assert.equal((await questions(quizId)).length, 6);
});

test('open questions go to an instructor; review sets the score and notifies the student', async () => {
  const xid = await newExercise({ title_en: 'Explain it' });
  await addQuestion(xid, { type: 'short_answer', prompt_en: 'Explain what a loop is.', accepted: '', points: '5' });
  await addQuestion(xid, { type: 'true_false', prompt_en: 'A list is mutable.', correct_tf: 'true', points: '1' });
  await teacher.browser.post(`/en/teach/exercises/${xid}/status`, { status: 'published' });
  const [open, tf] = await questions(xid);
  await student.browser.post(learn(`/exercises/${xid}/attempt`), { [`q_${open.id}`]: 'It repeats code.', [`q_${tf.id}`]: 'true' });
  const a = await h.db.one(`select * from academy.exercise_attempts where exercise_id = $1 and enrollment_id = $2`, [xid, student.enrollmentId]);
  assert.equal(a.status, 'needs_review');
  const list = await teacher.browser.get(`/en/teach/exercises/${xid}/attempts`);
  assert.equal(list.status, 200);
  assert.match(list.text, /Selam Student/);
  assert.equal((await otherTeacher.browser.get(`/en/teach/attempts/${a.id}`)).status, 404);
  assert.equal((await teacher.browser.get(`/en/teach/attempts/${a.id}`)).status, 200);
  await teacher.browser.post(`/en/teach/attempts/${a.id}/review`, { [`points_${open.id}`]: '9', feedback: 'x' });
  assert.equal((await h.db.one(`select status from academy.exercise_attempts where id = $1`, [a.id])).status, 'needs_review', 'points above the maximum are refused');
  await teacher.browser.post(`/en/teach/attempts/${a.id}/review`, { [`points_${open.id}`]: '4', feedback: 'Good, add an example.' });
  const r = await h.db.one(`select * from academy.exercise_attempts where id = $1`, [a.id]);
  assert.equal(r.status, 'reviewed');
  assert.equal(Number(r.score), 5);
  assert.equal(r.reviewed_by, teacher.id);
  assert.ok(await h.db.one(`select 1 as x from academy.notifications where user_id = $1 and kind = 'exercise.reviewed'`, [student.id]));
  assert.match((await student.browser.get(learn(`/exercises/${xid}?attempt=${a.id}`))).text, /Good, add an example\./);
});

test('code questions: hidden tests stay secret, browser results are never trusted, a runner verifies', async () => {
  const xid = await newExercise({ title_en: 'Double it' });
  await addQuestion(xid, {
    type: 'code', prompt_en: 'Read a number and print it doubled.', points: '4', starter_code: 'n = int(input())\n',
    test_name: ['Two', 'Secret'], test_stdin: ['2', '21'], test_expected: ['4', '42'], test_mode: ['exact', 'exact'], test_hidden: ['1'],
  });
  await teacher.browser.post(`/en/teach/exercises/${xid}/status`, { status: 'published' });
  const [q] = await questions(xid);
  assert.equal(q.options.tests.length, 2);
  const page = await student.browser.get(learn(`/exercises/${xid}`));
  assert.match(page.text, /editor\.bundle\.js/);
  assert.doesNotMatch(page.text, /Secret/, 'hidden test is not sent to the browser');
  const shipped = JSON.parse(page.text.match(/<script type="application\/json" data-tests>([^<]*)<\/script>/)[1]);
  assert.deepEqual(shipped.map(t => t.expected), ['4'], 'only the visible test (and its answer) reaches the browser');

  // 1) No runner configured: the claimed browser results do not grade anything
  const claimed = JSON.stringify([{ name: 'Two', passed: true }, { name: 'Secret', passed: true }]);
  await student.browser.post(learn(`/exercises/${xid}/attempt`), { [`q_${q.id}`]: 'print("hack")', [`q_${q.id}_client`]: claimed });
  let a = await h.db.one(`select * from academy.exercise_attempts where exercise_id = $1 order by attempt_no desc limit 1`, [xid]);
  assert.equal(a.status, 'needs_review');
  assert.equal(Number(a.score), 0);
  assert.equal(a.results[q.id].verification, 'not_configured');

  // 2) A Judge0-compatible runner. This fake never runs code: it pattern-matches the source and answers.
  const seen = [];
  const fake = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      const j = JSON.parse(body);
      seen.push({ path: req.url, token: req.headers['x-auth-token'], network: j.enable_network, cpu: j.cpu_time_limit });
      const good = j.source_code.includes('* 2');
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ stdout: good ? `${Number(j.stdin) * 2}\n` : 'nope\n', stderr: null, status: { id: 3, description: 'Accepted' } }));
    });
  });
  await new Promise(r => fake.listen(0, '127.0.0.1', r));
  process.env.CODE_RUNNER_URL = `http://127.0.0.1:${fake.address().port}`;
  process.env.CODE_RUNNER_TOKEN = 'runner-test-token';
  try {
    await student.browser.post(learn(`/exercises/${xid}/attempt`), { [`q_${q.id}`]: 'n = int(input())\nprint(n * 2)\n', [`q_${q.id}_client`]: '[]' });
    a = await h.db.one(`select * from academy.exercise_attempts where exercise_id = $1 order by attempt_no desc limit 1`, [xid]);
    assert.equal(a.status, 'graded');
    assert.equal(Number(a.score), 4);
    assert.equal(seen.length, 2, 'one sandbox run per test, including the hidden one');
    assert.ok(seen.every(s => s.token === 'runner-test-token' && s.network === false && s.cpu === 3 && /wait=true/.test(s.path)));
    await student.browser.post(learn(`/exercises/${xid}/attempt`), { [`q_${q.id}`]: 'print(n + 1)', [`q_${q.id}_client`]: claimed });
    a = await h.db.one(`select * from academy.exercise_attempts where exercise_id = $1 order by attempt_no desc limit 1`, [xid]);
    assert.equal(Number(a.score), 0, 'failing code scores zero even when the browser claims a pass');
    // the runner going down falls back to instructor review instead of failing the student
    await new Promise(r => fake.close(r));
    await student.browser.post(learn(`/exercises/${xid}/attempt`), { [`q_${q.id}`]: 'print(n * 2)' });
    a = await h.db.one(`select * from academy.exercise_attempts where exercise_id = $1 order by attempt_no desc limit 1`, [xid]);
    assert.equal(a.status, 'needs_review');
    assert.equal(a.results[q.id].verification, 'unavailable');
  } finally {
    delete process.env.CODE_RUNNER_URL; delete process.env.CODE_RUNNER_TOKEN;
    if (fake.listening) fake.close();
  }
});

test('playground page and the code worker are served with a locked-down policy', async () => {
  const pg = await student.browser.get('/en/playground');
  assert.equal(pg.status, 200);
  assert.match(pg.text, /data-workspace/);
  const w = await new h.Browser(app.base).raw('/js/py-worker.mjs');
  assert.equal(w.status, 200);
  assert.match(w.headers.get('content-security-policy'), /default-src 'none'/);
  assert.match(w.headers.get('content-security-policy'), /connect-src 'self'/);
  assert.equal((await new h.Browser(app.base).get('/en/playground')).status, 302, 'sign-in required');
});

test('live classes: generate from the schedule, reschedule, cancel, attendance with history', async () => {
  await h.db.query(`update academy.cohorts set starts_on = '2030-03-04', ends_on = '2030-03-17' where id = $1`, [cohortId]);
  await h.db.query(`insert into academy.cohort_schedule_slots (cohort_id, weekday, start_time, end_time) values ($1, 1, '17:30', '19:30'), ($1, 3, '17:30', '19:30')`, [cohortId]);
  const b = teacher.browser;
  await b.get(`/en/teach/cohorts/${cohortId}`);
  assert.equal((await otherTeacher.browser.post(`/en/teach/cohorts/${cohortId}/sessions/generate`, {})).status, 403);
  await b.post(`/en/teach/cohorts/${cohortId}/sessions/generate`, {});
  await b.post(`/en/teach/cohorts/${cohortId}/sessions/generate`, {});
  let sessions = await h.db.many(`select id, starts_at from academy.class_sessions where cohort_id = $1 order by starts_at`, [cohortId]);
  assert.equal(sessions.length, 4, 'two weeks x Monday/Wednesday, generating twice adds nothing');
  assert.equal(new Date(sessions[0].starts_at).toISOString(), '2030-03-04T14:30:00.000Z', '17:30 in Addis Ababa');

  // an extra session with a meeting link; non-https links are refused
  await b.post(`/en/teach/cohorts/${cohortId}/sessions`, { title: 'Review', date: '2030-03-09', start: '10:00', end: '12:00', meeting_url: 'http://meet.example.com/x' });
  assert.equal((await h.db.many(`select id from academy.class_sessions where cohort_id = $1`, [cohortId])).length, 4);
  await b.post(`/en/teach/cohorts/${cohortId}/sessions`, { title: 'Review', date: '2030-03-09', start: '10:00', end: '12:00', meeting_url: 'https://meet.example.com/x' });
  sessions = await h.db.many(`select id, title, meeting_url from academy.class_sessions where cohort_id = $1 order by starts_at`, [cohortId]);
  assert.equal(sessions.length, 5);
  const first = sessions[0];
  const classesPage = await student.browser.get(learn('/classes'));
  assert.equal(classesPage.status, 200);
  assert.match(classesPage.text, /Review/);

  // reschedule -> students notified
  const page = await b.get(`/en/teach/sessions/${first.id}`);
  assert.equal(page.status, 200);
  assert.equal((await otherTeacher.browser.get(`/en/teach/sessions/${first.id}`)).status, 403);
  await b.post(`/en/teach/sessions/${first.id}`, { title: 'Kick-off', date: '2030-03-05', start: '18:00', end: '20:00' });
  const moved = await h.db.one(`select starts_at, status from academy.class_sessions where id = $1`, [first.id]);
  assert.equal(new Date(moved.starts_at).toISOString(), '2030-03-05T15:00:00.000Z');
  assert.equal(moved.status, 'rescheduled');
  assert.ok(await h.db.one(`select 1 as x from academy.notifications where user_id = $1 and kind = 'session.rescheduled'`, [student.id]));

  // attendance, then a correction recorded in history
  const mark = { [`status_${student.enrollmentId}`]: 'present', [`status_${student2.enrollmentId}`]: 'absent' };
  await b.post(`/en/teach/sessions/${first.id}/attendance`, mark);
  assert.equal(await h.db.one(`select 1 as x from academy.attendance where session_id = $1`, [first.id]), null, 'a class in the future cannot be marked');
  // time passes: the class took place yesterday
  await h.db.query(`update academy.class_sessions set starts_at = now() - interval '26 hours', ends_at = now() - interval '24 hours', status = 'scheduled' where id = $1`, [first.id]);
  await b.post(`/en/teach/sessions/${first.id}/attendance`, mark);
  await b.post(`/en/teach/sessions/${first.id}/attendance`, { ...mark, [`status_${student2.enrollmentId}`]: 'late', [`note_${student2.enrollmentId}`]: 'Bus was late' });
  const att = await h.db.one(`select status, note from academy.attendance where session_id = $1 and enrollment_id = $2`, [first.id, student2.enrollmentId]);
  assert.deepEqual({ ...att }, { status: 'late', note: 'Bus was late' });
  const hist = await h.db.many(`select old_status, new_status from academy.attendance_history where session_id = $1 and enrollment_id = $2 order by id`, [first.id, student2.enrollmentId]);
  assert.deepEqual(hist.map(x => `${x.old_status}->${x.new_status}`), ['null->absent', 'absent->late']);
  // a student of another cohort cannot be marked through this session
  const other = await h.createOpenCohort({ capacity: 5, name: 'Elsewhere' });
  const stranger = await h.activeStudent(app.base, other.cohortId, course.id);
  await b.post(`/en/teach/sessions/${first.id}/attendance`, { [`status_${stranger.enrollmentId}`]: 'present' });
  assert.equal(await h.db.one(`select 1 as x from academy.attendance where enrollment_id = $1`, [stranger.enrollmentId]), null);
  assert.match((await student2.browser.get(learn('/classes'))).text, /Late/);

  // cancel -> students notified, the slot can be used again
  await b.post(`/en/teach/sessions/${sessions[1].id}/status`, { status: 'cancelled', reason: 'Public holiday' });
  assert.equal((await h.db.one(`select status from academy.class_sessions where id = $1`, [sessions[1].id])).status, 'cancelled');
  const n = await h.db.one(`select body from academy.notifications where user_id = $1 and kind = 'session.cancelled'`, [student.id]);
  assert.equal(n.body, 'Public holiday');
  assert.equal((await student.browser.get('/en/teach/schedule')).status, 403);
  assert.equal((await b.get('/en/teach/schedule')).status, 200);
});
