'use strict';
const express = require('express');
const config = require('../config');
const auth = require('../services/auth');
const courses = require('../services/courses');
const enrollments = require('../services/enrollments');
const access = require('../services/access');
const curriculum = require('../services/curriculum');
const assignments = require('../services/assignments');
const classes = require('../services/classes');
const db = require('../db');
const users = require('../services/users');
const mailer = require('../services/mailer');
const ratelimit = require('../services/ratelimit');
const { audit } = require('../services/audit');
const { Form, isUuid } = require('../lib/validate');
const { AppError, notFound } = require('../lib/errors');
const { requireUser, requireRole } = require('../middleware/auth');
const { noStore } = require('../middleware/security');
const { sha256 } = require('../lib/crypto');

const router = express.Router();
router.use(['/dashboard', '/applications', '/account'], noStore);

// Staff land on their own areas; students on their applications.
router.get('/dashboard', requireUser, async (req, res) => {
  const roles = req.user.roles;
  if (!roles.includes('student')) return res.redirect(res.locals.href(roles.includes('admin') ? '/admin' : '/teach'));
  const apps = await enrollments.forUser(req.user.id);
  const learning = await access.learningEnrollments(req.user.id);
  for (const c of learning) c.progress = await curriculum.progress(c.enrollment_id, c.course_id);
  const cohortIds = learning.filter(c => c.status === 'active').map(c => c.cohort_id);
  const [upcoming, announcements, recent] = await Promise.all([
    classes.upcomingFor(cohortIds, { limit: 4 }),
    classes.announcementsForStudent(req.user.id, { limit: 4 }),
    curriculum.recentLessons(req.user.id, 4),
  ]);
  // Work that needs attention: published assignments not yet submitted (or sent back for revision), soonest first.
  const todo = [];
  for (const c of learning.filter(x => x.status === 'active')) {
    const list = await assignments.forStudent({ id: c.enrollment_id, cohort_id: c.cohort_id, course_id: c.course_id });
    for (const a of list) if (!a.submission_status || a.submission_status === 'revision_requested') todo.push({ ...a, slug: c.slug });
  }
  todo.sort((x, y) => (x.due_at ? new Date(x.due_at) : Infinity) - (y.due_at ? new Date(y.due_at) : Infinity));
  const week = await db.one(
    `select (select count(*) from academy.lesson_progress p join academy.enrollments e on e.id = p.enrollment_id where e.user_id = $1 and p.completed_at > now() - interval '7 days')::int as lessons,
            (select count(*) from academy.submissions s where s.user_id = $1 and s.submitted_at > now() - interval '7 days')::int as submissions,
            (select count(*) from academy.exercise_attempts a where a.user_id = $1 and a.submitted_at > now() - interval '7 days')::int as exercises`, [req.user.id]);
  const feedback = await db.many(
    `select s.id, s.status, s.assignment_id, a.title_en, a.title_am, c.slug, g.score, a.max_score, g.graded_at from academy.submissions s
       join academy.grades g on g.submission_id = s.id join academy.assignments a on a.id = s.assignment_id join academy.courses c on c.id = a.course_id
      where s.user_id = $1 and s.status in ('graded', 'revision_requested') order by g.graded_at desc limit 3`, [req.user.id]);
  res.page('pages/student/dashboard', { title: res.locals.t('dashboard.title'), apps, learning, upcoming, announcements, recent, todo: todo.slice(0, 6), week, feedback, nav: 'dashboard' }, { layout: 'layouts/app' });
});

// ---------------------------------------------------------------- applying
async function loadApplyContext(req) {
  const course = await courses.getPublishedBySlug(req.params.slug, req.lang);
  if (!course) throw notFound('errors.course_not_found');
  const cohortId = req.method === 'GET' ? req.query.cohort : req.body.cohort_id;
  const cohort = isUuid(cohortId) ? course.cohorts.find(c => c.id === cohortId) : course.cohorts.find(c => c.accepting);
  return { course, cohort };
}

router.get('/courses/:slug/apply', requireRole('student'), async (req, res) => {
  const { course, cohort } = await loadApplyContext(req);
  const existing = await enrollments.openForCourse(req.user.id, course.id);
  res.page('pages/student/apply', {
    title: res.locals.t('apply.title', { course: course.content.title }), course, cohort, existing,
    form: { values: { preferred_language: req.lang, price_plan_id: course.plans.length === 1 ? course.plans[0].id : '' }, errors: {} },
    mustVerify: config.requireEmailVerification && !req.user.email_verified_at, nav: 'courses',
  });
});

router.post('/courses/:slug/apply', requireRole('student'), async (req, res) => {
  const { course, cohort } = await loadApplyContext(req);
  const f = new Form(req.body);
  f.uuid('cohort_id');
  if (course.plans.length) f.uuid('price_plan_id'); else f.values.price_plan_id = null;
  f.oneOf('preferred_language', ['en', 'am'], { fallback: req.lang });
  f.text('experience', { max: 2000, multiline: true });
  f.text('motivation', { required: true, min: 10, max: 2000, multiline: true });
  f.oneOf('has_laptop', ['yes', 'no'], { required: false });
  const existing = await enrollments.openForCourse(req.user.id, course.id);
  const render = (status, error) => res.page('pages/student/apply', {
    title: res.locals.t('apply.title', { course: course.content.title }), course, cohort, existing, form: f, error,
    mustVerify: config.requireEmailVerification && !req.user.email_verified_at, nav: 'courses',
  }, { status });
  if (!cohort) return render(409, 'apply.closed');
  if (!f.ok) return render(422);
  let id;
  try {
    await ratelimit.hit('apply_user', req.user.id);
    id = await enrollments.apply(req.user, {
      ...f.values, has_laptop: f.values.has_laptop == null ? null : f.values.has_laptop === 'yes',
    });
  } catch (err) {
    if (err instanceof AppError && [400, 403, 404, 409, 429].includes(err.status)) return render(err.status, err.key);
    throw err;
  }
  if (config.mail.staffInbox) {
    await mailer.send({
      to: config.mail.staffInbox,
      subject: `[Application] ${course.translations.en.title}: ${req.user.full_name}`,
      text: `${req.user.full_name} <${req.user.email}> applied for ${course.translations.en.title} (${cohort.name}).\n\nReview: ${config.appUrl}/en/admin/applications/${id}`,
      category: 'staff', template: 'new_application',
    });
  }
  res.flash('success', 'apply.submitted');
  res.redirect(303, res.locals.href(`/applications/${id}`));
});

// ---------------------------------------------------------------- applications
router.get('/applications/:id', requireUser, async (req, res) => {
  if (!isUuid(req.params.id)) throw notFound();
  const app = await enrollments.getForUser(req.params.id, req.user.id);
  const payments = require('../services/payments');
  const storage = require('../services/storage');
  const [billing, allMethods, payList] = await Promise.all([payments.billing(app), payments.methods({ activeOnly: true }), payments.listForEnrollment(app.id)]);
  const payMethods = allMethods.filter(m => m.currency === (app.quoted_currency || 'ETB') && m.kind !== 'chapa');
  const online = await require('../services/providers').chapaAvailable(app.quoted_currency || 'ETB');
  res.page('pages/student/application', { title: res.locals.t('applications.detail_title'), app, billing, payMethods, payList, online,
    maxMb: storage.MAX_UPLOAD_MB, uploadsEnabled: storage.enabled(), nav: 'dashboard' }, { layout: 'layouts/app' });
});

router.post('/applications/:id/:action', requireUser, async (req, res) => {
  if (!isUuid(req.params.id) || !['reply', 'withdraw'].includes(req.params.action)) throw notFound();
  const f = new Form(req.body);
  const message = f.text('message', { max: 2000, multiline: true });
  try {
    await enrollments.studentAction(req.user, req.params.id, req.params.action, message);
    res.flash('success', `applications.done_${req.params.action}`);
  } catch (err) {
    if (!(err instanceof AppError) || err.status === 404) throw err;
    res.flash('error', err.key);
  }
  res.redirect(303, res.locals.href(`/applications/${req.params.id}`));
});

// ---------------------------------------------------------------- account
const EDUCATION = ['secondary', 'diploma', 'undergraduate', 'graduate', 'other'];

async function accountPage(req, res, extra = {}, status = 200) {
  const me = await users.get(req.user.id);
  const prefs = (await db.one(`select * from academy.notification_preferences where user_id = $1`, [req.user.id])) || { email_learning: true, email_reminders: true, email_announcements: true };
  const values = {
    full_name: me.full_name, phone: me.phone, locale: me.locale,
    city: me.student?.city, country: me.student?.country, education_level: me.student?.education_level, occupation: me.student?.occupation,
  };
  res.page('pages/student/account', {
    title: res.locals.t('account.title'), me, education: EDUCATION, form: { values, errors: {} }, pwForm: { values: {}, errors: {} }, prefs, nav: 'account', ...extra,
  }, { layout: 'layouts/app', status });
}

router.get('/account', requireUser, (req, res) => accountPage(req, res));

// Email preferences for optional messages. Payment, enrollment, certificate and security emails are always sent.
router.post('/account/notifications', requireUser, async (req, res) => {
  const on = k => ['on', 'true', '1'].includes(String(req.body[k] || '').toLowerCase());
  const v = { email_learning: on('email_learning'), email_reminders: on('email_reminders'), email_announcements: on('email_announcements') };
  await db.query(
    `insert into academy.notification_preferences (user_id, email_learning, email_reminders, email_announcements) values ($1, $2, $3, $4)
     on conflict (user_id) do update set email_learning = excluded.email_learning, email_reminders = excluded.email_reminders,
       email_announcements = excluded.email_announcements, updated_at = now()`, [req.user.id, v.email_learning, v.email_reminders, v.email_announcements]);
  await audit(null, req, 'account.notification_preferences', 'user', req.user.id, v);
  res.flash('success', 'account.prefs_saved');
  res.redirect(303, res.locals.href('/account#notifications'));
});

router.post('/account', requireUser, async (req, res) => {
  const f = new Form(req.body);
  f.text('full_name', { required: true, min: 2, max: 120 });
  f.phone('phone');
  f.oneOf('locale', ['en', 'am'], { fallback: req.lang });
  f.text('city', { max: 80 });
  f.text('country', { max: 80 });
  f.oneOf('education_level', EDUCATION, { required: false });
  f.text('occupation', { max: 120 });
  if (!f.ok) return accountPage(req, res, { form: f }, 422);
  await users.updateAccount(req.user.id, f.values);
  if (req.user.roles.includes('student')) await users.updateStudentProfile(req.user.id, f.values);
  res.flash('success', 'account.saved');
  res.redirect(303, `/${f.values.locale}/account`);
});

router.post('/account/password', requireUser, async (req, res) => {
  const f = new Form(req.body);
  const current = typeof req.body.current_password === 'string' ? req.body.current_password.slice(0, 200) : '';
  if (!current) f.fail('current_password', 'validation.required');
  f.password('password', { confirmField: 'password_confirm' });
  if (!f.ok) return accountPage(req, res, { pwForm: f }, 422);
  await ratelimit.hit('login_email', sha256(req.user.email));
  const ok = await auth.changePassword(req.user.id, current, f.values.password, req.sessionToken);
  if (!ok) { f.fail('current_password', 'account.wrong_password'); return accountPage(req, res, { pwForm: f }, 422); }
  await audit(null, req, 'user.password_change', 'user', req.user.id);
  res.flash('success', 'account.password_changed');
  res.redirect(303, res.locals.href('/account'));
});

module.exports = router;
