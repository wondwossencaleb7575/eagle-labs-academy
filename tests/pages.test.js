'use strict';
// Render smoke test: builds one of everything through the real forms, then opens every Phase 2 page as each role in both
// languages. Catches template errors (a 500) and missing translations before a person ever sees them.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers');

let app, admin, teacher, student, ids = {};
const PDF = Buffer.from('%PDF-1.4\n%%EOF\n');

before(async () => {
  await h.resetDatabase();
  app = await h.startApp();
  admin = await h.staff(app.base, ['admin'], { name: 'Ada Admin' });
  teacher = await h.staff(app.base, ['instructor'], { name: 'Tigist Teacher' });
  const course = await h.db.one(`select id, slug from academy.courses where slug = 'python-programming'`);
  const { cohortId } = await h.createOpenCohort({ capacity: 10, name: 'Smoke cohort' });
  await h.db.query(`update academy.cohorts set starts_on = current_date - 7, ends_on = current_date + 50 where id = $1`, [cohortId]);
  await h.db.query(`insert into academy.cohort_schedule_slots (cohort_id, weekday, start_time, end_time) values ($1, 2, '17:30', '19:30')`, [cohortId]);
  await h.db.query(`insert into academy.course_instructors (course_id, user_id) values ($1, $2)`, [course.id, teacher.id]);
  await h.db.query(`insert into academy.cohort_instructors (cohort_id, user_id) values ($1, $2)`, [cohortId, teacher.id]);
  student = await h.activeStudent(app.base, cohortId, course.id, { name: 'Selam Student' });
  Object.assign(ids, { course: course.id, slug: course.slug, cohort: cohortId, enrollment: student.enrollmentId });

  const b = teacher.browser;
  await b.get('/en/teach');
  await b.post(`/en/teach/courses/${course.id}/modules`, { title_en: 'Week one', title_am: 'ሳምንት አንድ' });
  ids.module = (await h.db.one(`select id from academy.course_modules where course_id = $1 and title_en = 'Week one'`, [course.id])).id;
  await b.post(`/en/teach/modules/${ids.module}/status`, { status: 'published' });
  ids.lesson = (await b.post(`/en/teach/modules/${ids.module}/lessons`, { title_en: 'Hello Python', kind: 'text' })).location.split('/').pop();
  await b.post(`/en/teach/lessons/${ids.lesson}`, { module_id: ids.module, kind: 'text', title_en: 'Hello Python', body_en: 'Text **bold**', objectives_en: 'One' });
  await b.post(`/en/teach/lessons/${ids.lesson}/status`, { status: 'published' });
  await b.upload(`/en/teach/resources/lesson/${ids.lesson}`, { title: 'Slides', kind: 'file' }, [{ field: 'file', name: 'slides.pdf', content: PDF }]);
  ids.assignment = (await b.post(`/en/teach/courses/${course.id}/assignments`, { title_en: 'Mini project', submission_type: 'mixed', max_score: '10', max_files: '2', max_file_mb: '2', allowed_extensions: ['pdf', 'py'] })).location.split('/').pop();
  await b.post(`/en/teach/assignments/${ids.assignment}/status`, { status: 'published' });
  ids.exercise = (await b.post(`/en/teach/courses/${course.id}/exercises`, { title_en: 'Quick quiz', mode: 'practice', reveal_answers: 'after_each_attempt' })).location.split('/').pop();
  await b.post(`/en/teach/exercises/${ids.exercise}/questions`, { type: 'single_choice', prompt_en: 'Pick', choices: '* a\nb', points: '1' });
  await b.post(`/en/teach/exercises/${ids.exercise}/questions`, { type: 'code', prompt_en: 'Print hi', points: '1', test_name: ['t'], test_stdin: [''], test_expected: ['hi'], test_mode: ['exact'] });
  await b.post(`/en/teach/exercises/${ids.exercise}/status`, { status: 'published' });
  await b.post(`/en/teach/cohorts/${cohortId}/sessions/generate`, {});
  ids.session = (await h.db.one(`select id from academy.class_sessions where cohort_id = $1 order by starts_at limit 1`, [cohortId])).id;
  await b.post('/en/teach/announcements', { scope: 'cohort', target: cohortId, title: 'Welcome', body: 'Hi' });

  const s = student.browser;
  await s.upload(`/en/learn/${course.slug}/assignments/${ids.assignment}/submit`, { text_body: 'Done', code_body: 'print(1)' }, [{ field: 'files', name: 'a.py', content: 'print(1)' }]);
  const qs = await h.db.many(`select id, type from academy.exercise_questions where exercise_id = $1 order by position`, [ids.exercise]);
  await s.post(`/en/learn/${course.slug}/exercises/${ids.exercise}/attempt`, { [`q_${qs[0].id}`]: 'o1', [`q_${qs[1].id}`]: 'print("hi")' });
  ids.submission = (await h.db.one(`select id from academy.submissions where assignment_id = $1`, [ids.assignment])).id;
  ids.attempt = (await h.db.one(`select id from academy.exercise_attempts where exercise_id = $1`, [ids.exercise])).id;
  ids.application = (await h.db.one(`select id from academy.enrollments where id = $1`, [student.enrollmentId])).id;
});
after(async () => { await app.close(); await h.db.close(); });

const studentPages = () => [
  '/dashboard', '/learn', `/learn/${ids.slug}`, `/learn/${ids.slug}/lessons/${ids.lesson}`, `/learn/${ids.slug}/assignments/${ids.assignment}`,
  `/learn/${ids.slug}/exercises/${ids.exercise}`, `/learn/${ids.slug}/classes`, `/learn/${ids.slug}/resources`, '/notifications', '/playground', '/account',
];
const teacherPages = () => [
  '/teach', '/teach/schedule', `/teach/cohorts/${ids.cohort}`, `/teach/sessions/${ids.session}`, `/teach/assignments/${ids.assignment}/submissions`,
  `/teach/submissions/${ids.submission}`, `/teach/exercises/${ids.exercise}/attempts`, `/teach/attempts/${ids.attempt}`,
  `/teach/cohorts/${ids.cohort}/students/${ids.enrollment}`, '/teach/announcements', '/teach/profile', '/teach/courses', `/teach/courses/${ids.course}`,
  `/teach/lessons/${ids.lesson}`, `/teach/courses/${ids.course}/assignments/new`, `/teach/assignments/${ids.assignment}`,
  `/teach/courses/${ids.course}/exercises/new`, `/teach/exercises/${ids.exercise}`, `/learn/${ids.slug}`, `/learn/${ids.slug}/lessons/${ids.lesson}`,
  `/learn/${ids.slug}/exercises/${ids.exercise}`, `/learn/${ids.slug}/resources`,
];
const adminPages = () => ['/admin', '/admin/learning', `/admin/applications/${ids.application}`, '/admin/cohorts', `/admin/courses/${ids.course}`, ...teacherPages()];

for (const lang of ['en', 'am']) {
  for (const [role, list] of [['student', studentPages], ['instructor', teacherPages], ['admin', adminPages]]) {
    test(`${role} pages render in ${lang}`, async () => {
      const b = { student, instructor: teacher, admin }[role].browser;
      for (const p of list()) {
        const res = await b.get(`/${lang}${p}`);
        assert.equal(res.status, 200, `${lang}${p} -> ${res.status}`);
        assert.doesNotMatch(res.text, /\b(learn|builder|classes|exercises|assignments|notify|playground|attendance|teach)\.[a-z_]+\b(?![^<]*>)/, `untranslated key on ${lang}${p}`);
      }
    });
  }
}
