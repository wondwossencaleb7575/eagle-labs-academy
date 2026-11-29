'use strict';
// Render smoke test: builds one of everything through the real forms (helpers.seedLearning), then opens every Phase 2 page as each role in both
// languages. Catches template errors (a 500) and missing translations before a person ever sees them.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers');

let app, admin, teacher, student, ids;

before(async () => {
  await h.resetDatabase();
  app = await h.startApp();
  ({ admin, teacher, student, ids } = await h.seedLearning(app.base));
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
