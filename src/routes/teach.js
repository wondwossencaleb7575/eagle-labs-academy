'use strict';
// Instructor area (Phase 1): profile, assigned courses, assigned cohorts with schedules and rosters.
// Teaching tools (lessons, grading, attendance) arrive in Phase 2 and will hang off these same assignments.
const express = require('express');
const db = require('../db');
const users = require('../services/users');
const { cohortsFor } = require('../services/courses');
const { Form } = require('../lib/validate');
const { requireRole } = require('../middleware/auth');
const { noStore } = require('../middleware/security');

const router = express.Router();
router.use(noStore, requireRole('instructor', 'admin'));

async function assignments(userId) {
  const courseRows = await db.many(
    `select c.id, c.slug, c.status, c.delivery_mode, c.schedule_days, c.duration_weeks, c.session_count, ci.role,
            en.title as title_en, coalesce(nullif(am.title, ''), en.title) as title_am
       from academy.course_instructors ci join academy.courses c on c.id = ci.course_id
       left join academy.course_translations en on en.course_id = c.id and en.locale = 'en'
       left join academy.course_translations am on am.course_id = c.id and am.locale = 'am'
      where ci.user_id = $1 order by en.title`, [userId]);
  // Cohorts this instructor teaches directly, plus the live cohorts of courses they lead.
  const cohortIds = (await db.many(
    `select co.id from academy.cohorts co
      where co.status <> 'cancelled' and (
            exists (select 1 from academy.cohort_instructors x where x.cohort_id = co.id and x.user_id = $1)
         or exists (select 1 from academy.course_instructors y where y.course_id = co.course_id and y.user_id = $1))`, [userId])).map(r => r.id);
  const courseIds = cohortIds.length
    ? (await db.many(`select distinct course_id from academy.cohorts where id = any($1::uuid[])`, [cohortIds])).map(r => r.course_id) : [];
  const cohorts = (await cohortsFor(courseIds, { publicOnly: false })).filter(c => cohortIds.includes(c.id));
  const titles = cohorts.length ? await db.many(
    `select c.id, c.slug, en.title as title_en, coalesce(nullif(am.title, ''), en.title) as title_am from academy.courses c
       left join academy.course_translations en on en.course_id = c.id and en.locale = 'en'
       left join academy.course_translations am on am.course_id = c.id and am.locale = 'am' where c.id = any($1::uuid[])`, [courseIds]) : [];
  const roster = cohortIds.length ? await db.many(
    `select e.cohort_id, e.status, u.full_name, u.email from academy.enrollments e join academy.users u on u.id = e.user_id
      where e.cohort_id = any($1::uuid[]) and e.status in ('approved', 'active', 'completed') order by u.full_name`, [cohortIds]) : [];
  for (const c of cohorts) {
    c.course = titles.find(t => t.id === c.course_id);
    c.students = roster.filter(r => r.cohort_id === c.id);
  }
  return { courses: courseRows, cohorts };
}

router.get('/', async (req, res) => {
  const data = await assignments(req.user.id);
  res.page('pages/teach/index', { title: res.locals.t('teach.title'), ...data, nav: 'teach' }, { layout: 'layouts/app' });
});

async function profilePage(req, res, form, status = 200) {
  const me = await users.get(req.user.id);
  const p = me.instructor || {};
  res.page('pages/teach/profile', {
    title: res.locals.t('teach.profile_title'), me,
    form: form || { values: { headline_en: p.headline_en, headline_am: p.headline_am, bio_en: p.bio_en, bio_am: p.bio_am, photo_url: p.photo_url }, errors: {} },
    nav: 'teach-profile',
  }, { layout: 'layouts/app', status });
}

router.get('/profile', (req, res) => profilePage(req, res));

router.post('/profile', async (req, res) => {
  const f = new Form(req.body);
  f.text('headline_en', { max: 160 });
  f.text('headline_am', { max: 160 });
  f.text('bio_en', { max: 4000, multiline: true });
  f.text('bio_am', { max: 4000, multiline: true });
  f.url('photo_url');
  if (!f.ok) return profilePage(req, res, f, 422);
  // Instructors edit their own text; only an administrator decides whether the profile is shown publicly.
  await users.updateInstructorProfile(req.user.id, f.values, { allowPublish: false });
  res.flash('success', 'teach.profile_saved');
  res.redirect(303, res.locals.href('/teach/profile'));
});

module.exports = router;
