'use strict';
// Administration. Every route requires the admin role (checked on the server from the database).
// Every state-changing action is validated, audited and rate-limited.
const express = require('express');
const config = require('../config');
const db = require('../db');
const courses = require('../services/courses');
const cohorts = require('../services/cohorts');
const enrollments = require('../services/enrollments');
const users = require('../services/users');
const content = require('../services/content');
const stats = require('../services/stats');
const payments = require('../services/payments');
const mailer = require('../services/mailer');
const ratelimit = require('../services/ratelimit');
const { audit, list: auditList } = require('../services/audit');
const { Form, clean, isUuid, page: pageNum } = require('../lib/validate');
const { AppError, notFound } = require('../lib/errors');
const { requireRole } = require('../middleware/auth');
const { noStore } = require('../middleware/security');
const { translate } = require('../i18n');

const router = express.Router();
router.use(noStore, requireRole('admin'));
router.use((req, res, next) => (req.method === 'POST' ? ratelimit.hit('admin_action', req.user.id).then(() => next(), next) : next()));
router.param('id', (req, res, next, id) => (isUuid(id) ? next() : next(notFound())));

const app = (view, data) => [`pages/admin/${view}`, data, { layout: 'layouts/app' }];
const back = (res, path) => res.redirect(303, res.locals.href(`/admin${path}`));
// Known, user-facing failures become a flash message on the page the admin came from; anything else is a real error.
async function attempt(res, path, fn) {
  try { await fn(); }
  catch (err) {
    if (!(err instanceof AppError) || err.status >= 500) throw err;
    res.flash('error', err.key, err.vars);
  }
  back(res, path);
}

// ---------------------------------------------------------------- overview
router.get('/', async (req, res) => {
  const [overview, pending, messages, business] = await Promise.all([
    stats.overview(),
    enrollments.adminList({ status: 'submitted', perPage: 6 }),
    content.messages({ status: 'new' }),
    db.one(`select (select count(*) from academy.payments where status in ('pending', 'under_review'))::int as payments_waiting,
                   (select count(*) from academy.enrollments where status = 'approved')::int as approved_unpaid,
                   (select count(*) from academy.email_log where status = 'failed')::int as emails_failed,
                   (select count(*) from academy.certificates where revoked_at is null)::int as certificates`),
  ]);
  res.page(...app('overview', { title: res.locals.t('admin.overview.title'), overview, business, pending: pending.slice(0, 6), messages: messages.slice(0, 5), nav: 'admin' }));
});

// ---------------------------------------------------------------- users
router.get('/users', async (req, res) => {
  const filters = { q: clean(req.query.q).slice(0, 80), role: users.ROLES.includes(req.query.role) ? req.query.role : '', status: ['active', 'suspended'].includes(req.query.status) ? req.query.status : '' };
  const page = pageNum(req.query.page);
  const rows = await users.list({ ...filters, page });
  res.page(...app('users', { title: res.locals.t('admin.users.title'), rows: rows.slice(0, 30), hasNext: rows.length > 30, page, filters, nav: 'admin-users' }));
});

router.get('/users/:id', async (req, res) => {
  const u = await users.get(req.params.id);
  const apps = await enrollments.forUser(u.id);
  const form = { values: { ...(u.instructor || {}) }, errors: {} };
  res.page(...app('user', { title: u.full_name, u, apps, form, nav: 'admin-users' }));
});

router.post('/users/:id/status', (req, res) => attempt(res, `/users/${req.params.id}`, async () => {
  const f = new Form(req.body);
  const status = f.oneOf('status', ['active', 'suspended']);
  if (!f.ok) throw new AppError(400, 'validation.invalid');
  await db.tx(async q => {
    await users.setStatus(q, req.user, req.params.id, status);
    await audit(q, req, `user.${status === 'active' ? 'reactivate' : 'suspend'}`, 'user', req.params.id);
  });
  res.flash('success', 'admin.users.status_saved');
}));

router.post('/users/:id/roles', (req, res) => attempt(res, `/users/${req.params.id}`, async () => {
  const f = new Form(req.body);
  const role = f.oneOf('role', users.ROLES);
  const op = f.oneOf('op', ['grant', 'revoke']);
  if (!f.ok) throw new AppError(400, 'validation.invalid');
  await db.tx(async q => {
    await users.setRole(q, req.user, req.params.id, role, op === 'grant');
    await audit(q, req, `role.${op}`, 'user', req.params.id, { role });
  });
  res.flash('success', 'admin.users.roles_saved');
}));

router.post('/users/:id/instructor-profile', async (req, res) => {
  const f = new Form(req.body);
  f.text('headline_en', { max: 160 }); f.text('headline_am', { max: 160 });
  f.text('bio_en', { max: 4000, multiline: true }); f.text('bio_am', { max: 4000, multiline: true });
  f.url('photo_url'); f.bool('is_public'); f.int('position', { min: 0, max: 1000 });
  const u = await users.get(req.params.id);
  if (!u.roles.includes('instructor')) { res.flash('error', 'admin.not_an_instructor'); return back(res, `/users/${u.id}`); }
  if (!f.ok) {
    const apps = await enrollments.forUser(u.id);
    return res.page(`pages/admin/user`, { title: u.full_name, u, apps, form: f, nav: 'admin-users' }, { layout: 'layouts/app', status: 422 });
  }
  await users.updateInstructorProfile(u.id, f.values, { allowPublish: true });
  await audit(null, req, 'instructor_profile.update', 'user', u.id, { is_public: f.values.is_public });
  res.flash('success', 'admin.users.profile_saved');
  back(res, `/users/${u.id}`);
});

// ---------------------------------------------------------------- courses
const LEVELS = ['beginner', 'intermediate', 'advanced'];
const DELIVERY = ['online', 'in_person', 'hybrid'];
const DAYS = ['1', '2', '3', '4', '5', '6', '7'];
const TR_FIELDS = [['title', 140], ['subtitle', 240], ['summary', 600], ['description', 8000], ['audience', 600], ['outcome', 1000]];

function parseCourse(body, categories) {
  const f = new Form(body);
  f.slug('slug');
  const cat = clean(body.category_id);
  if (cat && !categories.some(c => c.id === cat)) f.fail('category_id', 'validation.invalid');
  f.values.category_id = cat || null;
  f.oneOf('level', LEVELS);
  f.oneOf('delivery_mode', DELIVERY);
  f.int('duration_weeks', { min: 1, max: 104 });
  f.int('session_count', { min: 1, max: 1000 });
  f.values.schedule_days = f.manyOf('schedule_days', DAYS).map(Number).sort();
  f.manyOf('languages', ['en', 'am'], { min: 1 });
  f.url('cover_image_url');
  f.bool('is_featured');
  f.int('position', { min: 0, max: 10000 });
  const translations = {};
  for (const locale of ['en', 'am']) {
    const tr = {};
    for (const [field, max] of TR_FIELDS) tr[field] = f.text(`${locale}_${field}`, { required: locale === 'en' && ['title', 'summary'].includes(field), max, multiline: ['description', 'audience', 'outcome'].includes(field) });
    tr.objectives = f.lines(`${locale}_objectives`);
    tr.prerequisites = f.lines(`${locale}_prerequisites`);
    translations[locale] = tr;
  }
  f.values.translations = translations;
  const monthly = f.money('monthly_amount');
  const full = f.money('full_amount');
  const months = f.int('full_months', { min: 1, max: 24 });
  if (full != null && months == null) f.fail('full_months', 'validation.required');
  f.values.plans = [{ kind: 'monthly', amount: monthly, months: null }, { kind: 'full_course', amount: full, months: full != null ? months : null }];
  // Modules and lessons are managed in the content builder (/teach/courses/:id), not here.
  return f;
}

// Turns a stored course into form values (the inverse of parseCourse).
function courseValues(c) {
  const v = {
    slug: c.slug, category_id: c.category_id, level: c.level, delivery_mode: c.delivery_mode, duration_weeks: c.duration_weeks,
    session_count: c.session_count, schedule_days: (c.schedule_days || []).map(String), languages: c.languages, cover_image_url: c.cover_image_url,
    is_featured: c.is_featured, position: c.position,
  };
  for (const locale of ['en', 'am']) {
    const tr = c.translations?.[locale] || {};
    for (const [field] of TR_FIELDS) v[`${locale}_${field}`] = tr[field];
    v[`${locale}_objectives`] = (tr.objectives || []).join('\n');
    v[`${locale}_prerequisites`] = (tr.prerequisites || []).join('\n');
  }
  const monthly = (c.plans || []).find(p => p.kind === 'monthly' && p.is_active);
  const full = (c.plans || []).find(p => p.kind === 'full_course' && p.is_active);
  v.monthly_amount = monthly ? Number(monthly.amount) : '';
  v.full_amount = full ? Number(full.amount) : '';
  v.full_months = full ? full.months : '';
  return v;
}

router.get('/courses', async (req, res) => {
  const status = ['draft', 'published', 'archived'].includes(req.query.status) ? req.query.status : '';
  res.page(...app('courses', { title: res.locals.t('admin.courses.title'), rows: await courses.adminList({ status }), status, nav: 'admin-courses' }));
});

router.get('/courses/new', async (req, res) => {
  res.page(...app('course-form', {
    title: res.locals.t('admin.courses.new'), course: null, categories: await courses.listCategories(),
    form: { values: { level: 'beginner', delivery_mode: 'online', languages: ['en'], schedule_days: [] }, errors: {} }, nav: 'admin-courses',
  }));
});

router.post('/courses', async (req, res) => {
  const categories = await courses.listCategories();
  const f = parseCourse(req.body, categories);
  const fail = status => res.page('pages/admin/course-form', { title: res.locals.t('admin.courses.new'), course: null, categories, form: f, nav: 'admin-courses' }, { layout: 'layouts/app', status });
  if (!f.ok) return fail(422);
  let id;
  try {
    id = await db.tx(async q => {
      const newId = await courses.save(q, null, f.values, req.user.id);
      await audit(q, req, 'course.create', 'course', newId, { slug: f.values.slug });
      return newId;
    });
  } catch (err) {
    if (err instanceof AppError && err.status === 409) { f.fail('slug', err.key); return fail(409); }
    throw err;
  }
  res.flash('success', 'admin.courses.created');
  back(res, `/courses/${id}`);
});

async function courseEditPage(req, res, form, status = 200) {
  const [course, categories, instructors, cohortRows] = await Promise.all([
    courses.adminGet(req.params.id), courses.listCategories(), users.instructors(), cohorts.list({ courseId: req.params.id }),
  ]);
  res.page('pages/admin/course-form', {
    title: course.translations.en?.title || course.slug, course, categories, instructors, cohorts: cohortRows,
    form: form || { values: courseValues(course), errors: {} }, nav: 'admin-courses',
  }, { layout: 'layouts/app', status });
}

router.get('/courses/:id', (req, res) => courseEditPage(req, res));

router.post('/courses/:id', async (req, res) => {
  const f = parseCourse(req.body, await courses.listCategories());
  if (!f.ok) return courseEditPage(req, res, f, 422);
  try {
    await db.tx(async q => {
      await courses.save(q, req.params.id, f.values, req.user.id);
      await audit(q, req, 'course.update', 'course', req.params.id, { slug: f.values.slug });
    });
  } catch (err) {
    if (err instanceof AppError && err.status === 409) { f.fail('slug', err.key); return courseEditPage(req, res, f, 409); }
    throw err;
  }
  res.flash('success', 'admin.courses.saved');
  back(res, `/courses/${req.params.id}`);
});

router.post('/courses/:id/status', (req, res) => attempt(res, `/courses/${req.params.id}`, async () => {
  const f = new Form(req.body);
  const status = f.oneOf('status', ['draft', 'published', 'archived']);
  if (!f.ok) throw new AppError(400, 'validation.invalid');
  await db.tx(async q => {
    const from = await courses.setStatus(q, req.params.id, status);
    await audit(q, req, 'course.status', 'course', req.params.id, { from, to: status });
  });
  res.flash('success', `admin.courses.status_${status}`);
}));

function parseAssignments(body) {
  const ids = [].concat(body.instructor_ids || []).map(clean).filter(isUuid);
  return [...new Set(ids)].map(userId => ({ userId, role: clean(body[`role_${userId}`]) === 'assistant' ? 'assistant' : 'lead' }));
}

router.post('/courses/:id/instructors', (req, res) => attempt(res, `/courses/${req.params.id}`, async () => {
  const entries = parseAssignments(req.body);
  await db.tx(async q => {
    await courses.setInstructors(q, req.params.id, entries);
    await audit(q, req, 'course.instructors', 'course', req.params.id, { instructors: entries.map(e => e.userId) });
  });
  res.flash('success', 'admin.courses.instructors_saved');
}));

// ---------------------------------------------------------------- categories
router.get('/categories', async (req, res) => {
  res.page(...app('categories', { title: res.locals.t('admin.categories.title'), rows: await courses.listCategories(), form: { values: {}, errors: {} }, nav: 'admin-categories' }));
});

function parseCategory(body) {
  const f = new Form(body);
  f.slug('slug', { max: 60 }); f.text('name_en', { required: true, max: 80 }); f.text('name_am', { max: 80 }); f.int('position', { min: 0, max: 10000 });
  return f;
}
router.post('/categories', (req, res) => attempt(res, '/categories', async () => {
  const f = parseCategory(req.body);
  if (!f.ok) throw new AppError(400, Object.values(f.errors)[0]);
  const id = await courses.saveCategory(null, f.values);
  await audit(null, req, 'category.create', 'category', id, { slug: f.values.slug });
  res.flash('success', 'admin.categories.saved');
}));
router.post('/categories/:id', (req, res) => attempt(res, '/categories', async () => {
  const f = parseCategory(req.body);
  if (!f.ok) throw new AppError(400, Object.values(f.errors)[0]);
  await courses.saveCategory(req.params.id, f.values);
  await audit(null, req, 'category.update', 'category', req.params.id, { slug: f.values.slug });
  res.flash('success', 'admin.categories.saved');
}));
router.post('/categories/:id/delete', (req, res) => attempt(res, '/categories', async () => {
  await courses.deleteCategory(req.params.id);
  await audit(null, req, 'category.delete', 'category', req.params.id);
  res.flash('success', 'admin.categories.deleted');
}));

// ---------------------------------------------------------------- cohorts
const COHORT_STATUS = ['planned', 'active', 'completed', 'cancelled'];

function parseCohort(body, courseIds, instructorIds) {
  const f = new Form(body);
  const courseId = f.uuid('course_id');
  if (courseId && !courseIds.includes(courseId)) f.fail('course_id', 'validation.invalid');
  f.text('name', { required: true, max: 120 });
  f.date('starts_on'); f.date('ends_on'); f.date('enrollment_deadline');
  if (f.values.starts_on && f.values.ends_on && f.values.ends_on < f.values.starts_on) f.fail('ends_on', 'admin.cohorts.end_before_start');
  f.oneOf('delivery_mode', DELIVERY, { required: false });
  const langs = f.manyOf('languages', ['en', 'am']);
  f.values.languages = langs.length ? langs : null;
  f.text('location', { max: 200 });
  f.int('capacity', { required: true, min: 1, max: 10000 });
  f.oneOf('enrollment_status', ['open', 'closed']);
  f.oneOf('status', COHORT_STATUS);
  // Weekly schedule rows
  const days = [].concat(body.slot_day ?? []), starts = [].concat(body.slot_start ?? []), ends = [].concat(body.slot_end ?? []);
  f.values.slots = [];
  const seen = new Set();
  for (let i = 0; i < Math.min(days.length, 21); i++) {
    const d = clean(days[i]), s = clean(starts[i]), e = clean(ends[i]);
    if (!d && !s && !e) continue;
    if (!DAYS.includes(d) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(s) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(e) || e <= s) { f.fail('slots', 'admin.cohorts.bad_slot'); continue; }
    if (seen.has(`${d}-${s}`)) { f.fail('slots', 'admin.cohorts.duplicate_slot'); continue; }
    seen.add(`${d}-${s}`);
    f.values.slots.push({ weekday: Number(d), start: s, end: e });
  }
  f.values.instructors = parseAssignments(body).filter(a => instructorIds.includes(a.userId));
  return f;
}

async function cohortChoices() {
  const [courseRows, instructors] = await Promise.all([courses.adminList({}), users.instructors()]);
  return { courseRows: courseRows.filter(c => c.status !== 'archived'), instructors };
}

router.get('/cohorts', async (req, res) => {
  const filters = { courseId: isUuid(req.query.course) ? req.query.course : '', status: COHORT_STATUS.includes(req.query.status) ? req.query.status : '' };
  const [rows, courseRows] = await Promise.all([cohorts.list(filters), courses.adminList({})]);
  res.page(...app('cohorts', { title: res.locals.t('admin.cohorts.title'), rows, courseRows, filters, nav: 'admin-cohorts' }));
});

router.get('/cohorts/new', async (req, res) => {
  const choices = await cohortChoices();
  const courseId = isUuid(req.query.course) ? req.query.course : '';
  res.page(...app('cohort-form', {
    title: res.locals.t('admin.cohorts.new'), cohort: null, ...choices,
    form: { values: { course_id: courseId, capacity: 20, enrollment_status: 'closed', status: 'planned', slots: [], instructors: [] }, errors: {} }, nav: 'admin-cohorts',
  }));
});

router.post('/cohorts', async (req, res) => {
  const choices = await cohortChoices();
  const f = parseCohort(req.body, choices.courseRows.map(c => c.id), choices.instructors.map(i => i.id));
  if (!f.ok) return res.page('pages/admin/cohort-form', { title: res.locals.t('admin.cohorts.new'), cohort: null, ...choices, form: f, nav: 'admin-cohorts' }, { layout: 'layouts/app', status: 422 });
  const id = await db.tx(async q => {
    const newId = await cohorts.save(q, null, f.values, req.user.id);
    await audit(q, req, 'cohort.create', 'cohort', newId, { course_id: f.values.course_id, capacity: f.values.capacity });
    return newId;
  });
  res.flash('success', 'admin.cohorts.created');
  back(res, `/cohorts/${id}`);
});

async function cohortEditPage(req, res, form, status = 200, error) {
  const [cohort, choices, apps] = await Promise.all([cohorts.get(req.params.id), cohortChoices(), enrollments.adminList({ cohortId: req.params.id, perPage: 200 })]);
  const values = form ? null : {
    course_id: cohort.course_id, name: cohort.name, starts_on: isoDate(cohort.starts_on), ends_on: isoDate(cohort.ends_on),
    enrollment_deadline: isoDate(cohort.enrollment_deadline), delivery_mode: cohort.delivery_mode, languages: cohort.languages || [],
    location: cohort.location, capacity: cohort.capacity, enrollment_status: cohort.enrollment_status, status: cohort.status,
    slots: cohort.slots.map(s => ({ weekday: s.weekday, start: String(s.start_time).slice(0, 5), end: String(s.end_time).slice(0, 5) })),
    instructors: cohort.instructors.map(i => ({ userId: i.id, role: i.role })),
  };
  if (!choices.courseRows.some(c => c.id === cohort.course_id)) choices.courseRows.push({ id: cohort.course_id, title: cohort.course.title, status: cohort.course.status });
  res.page('pages/admin/cohort-form', { title: cohort.name, cohort, ...choices, apps, error, form: form || { values, errors: {} }, nav: 'admin-cohorts' }, { layout: 'layouts/app', status });
}
const isoDate = d => (d ? String(d).slice(0, 10) : '');

router.get('/cohorts/:id', (req, res) => cohortEditPage(req, res));

router.post('/cohorts/:id', async (req, res) => {
  const choices = await cohortChoices();
  const current = await cohorts.get(req.params.id);
  const f = parseCohort(req.body, [...choices.courseRows.map(c => c.id), current.course_id], choices.instructors.map(i => i.id));
  if (!f.ok) return cohortEditPage(req, res, f, 422);
  try {
    await db.tx(async q => {
      await cohorts.save(q, req.params.id, f.values, req.user.id);
      await audit(q, req, 'cohort.update', 'cohort', req.params.id, { capacity: f.values.capacity, enrollment_status: f.values.enrollment_status, status: f.values.status });
    });
  } catch (err) {
    if (err instanceof AppError && err.status < 500) return cohortEditPage(req, res, f, err.status, translate(req.lang, err.key, err.vars));
    throw err;
  }
  res.flash('success', 'admin.cohorts.saved');
  back(res, `/cohorts/${req.params.id}`);
});

// ---------------------------------------------------------------- applications
const APP_STATUS = ['submitted', 'info_requested', 'approved', 'rejected', 'withdrawn', 'active', 'completed', 'cancelled'];

router.get('/applications', async (req, res) => {
  const filters = {
    status: APP_STATUS.includes(req.query.status) ? req.query.status : '',
    courseId: isUuid(req.query.course) ? req.query.course : '',
    q: clean(req.query.q).slice(0, 80),
  };
  const page = pageNum(req.query.page);
  const [rows, courseRows] = await Promise.all([enrollments.adminList({ ...filters, page }), courses.adminList({})]);
  res.page(...app('applications', { title: res.locals.t('admin.applications.title'), rows: rows.slice(0, 30), hasNext: rows.length > 30, page, filters, courseRows, statuses: APP_STATUS, nav: 'admin-applications' }));
});

router.get('/applications/:id', async (req, res) => {
  const a = await enrollments.get(req.params.id);
  if (!a) throw notFound();
  const [billing, payMethods, payList] = await Promise.all([
    payments.billing({ ...a, quoted_months: a.quoted_months, starts_on: a.starts_on, ends_on: a.ends_on }),
    payments.methods(), payments.listForEnrollment(a.id),
  ]);
  res.page(...app('application', { title: a.full_name, a, billing, payMethods, payList, nav: 'admin-applications' }));
});

router.post('/applications/:id/action', (req, res) => attempt(res, `/applications/${req.params.id}`, async () => {
  const f = new Form(req.body);
  const action = f.oneOf('action', Object.keys(enrollments.STAFF_ACTIONS));
  const message = f.text('message', { max: 2000, multiline: true });
  if (!f.ok) throw new AppError(400, Object.values(f.errors)[0] || 'validation.invalid');
  const result = await enrollments.staffAction(req.user, req.params.id, action, message);
  await audit(null, req, action === 'activate' ? 'enrollment.activate_override' : `enrollment.${action}`, 'enrollment', req.params.id, { from: result.from, to: result.status, reason: action === 'activate' ? message : undefined });
  // Tell the student, in their own language.
  const student = await db.one(`select u.email, u.full_name, u.locale from academy.users u where u.id = $1`, [result.user_id]);
  const slug = (await db.one(`select slug from academy.courses where id = $1`, [result.course_id])).slug;
  const course = await db.one(`select en.title as en, coalesce(nullif(am.title, ''), en.title) as am from academy.course_translations en
    left join academy.course_translations am on am.course_id = en.course_id and am.locale = 'am' where en.course_id = $1 and en.locale = 'en'`, [result.course_id]);
  const lang = student.locale;
  const sent = await mailer.send({
    to: student.email,
    subject: translate(lang, `emails.decision.${result.status}.subject`, { course: course[lang] }),
    text: translate(lang, `emails.decision.${result.status}.body`, {
      name: student.full_name, course: course[lang], message: message ? `\n\n${message}\n` : '',
      link: result.status === 'active' ? `${config.appUrl}/${lang}/learn/${slug}` : `${config.appUrl}/${lang}/applications/${req.params.id}`,
    }),
    category: 'enrollment', template: `decision_${result.status}`, userId: result.user_id, lang,
  });
  res.flash('success', sent ? `admin.applications.done_${action}` : `admin.applications.done_${action}_no_email`);
}));

// Payment received outside the platform: recorded and approved at once (activates an approved enrollment, issues a receipt).
router.post('/applications/:id/record-payment', (req, res) => attempt(res, `/applications/${req.params.id}`, async () => {
  const f = new Form(req.body);
  const amount = f.money('amount', { required: true, max: 10000000 });
  const reference = f.text('reference', { max: 120 });
  const note = f.text('note', { max: 1000 });
  const m = clean(req.body.method);
  const methodId = m.startsWith('m:') && isUuid(m.slice(2)) ? m.slice(2) : null;
  const kind = m.startsWith('k:') ? m.slice(2) : null;
  if (!f.ok) throw new AppError(400, Object.values(f.errors)[0]);
  const r = await payments.recordManual(req.user, req.params.id, { methodId, kind, amount, reference, note });
  await audit(null, req, 'payment.record_manual', 'payment', r.p.id, { enrollment: req.params.id, amount: r.p.amount, currency: r.p.currency, receipt: r.number, activated: r.activated });
  res.flash('success', 'admin.payments.recorded', { number: r.number });
}));

router.post('/applications/:id/note', (req, res) => attempt(res, `/applications/${req.params.id}`, async () => {
  const f = new Form(req.body);
  const note = f.text('internal_note', { max: 4000, multiline: true });
  if (!f.ok) throw new AppError(400, 'validation.too_long');
  await enrollments.setInternalNote(req.params.id, note);
  await audit(null, req, 'enrollment.note', 'enrollment', req.params.id);
  res.flash('success', 'admin.applications.note_saved');
}));

// ---------------------------------------------------------------- FAQs
function parseFaq(body, courseIds) {
  const f = new Form(body);
  const cid = clean(body.course_id);
  if (cid && !courseIds.includes(cid)) f.fail('course_id', 'validation.invalid');
  f.values.course_id = cid || null;
  f.int('position', { min: 0, max: 10000 });
  f.text('question_en', { required: true, max: 300 }); f.text('answer_en', { required: true, max: 4000, multiline: true });
  f.text('question_am', { max: 300 }); f.text('answer_am', { max: 4000, multiline: true });
  f.bool('is_published');
  return f;
}
router.get('/faqs', async (req, res) => {
  res.page(...app('faqs', { title: res.locals.t('admin.faqs.title'), rows: await content.allFaqs(), nav: 'admin-faqs' }));
});
router.get('/faqs/new', async (req, res) => {
  res.page(...app('faq-form', { title: res.locals.t('admin.faqs.new'), faq: null, courseRows: await courses.adminList({}), form: { values: { is_published: true }, errors: {} }, nav: 'admin-faqs' }));
});
router.get('/faqs/:id', async (req, res) => {
  const faq = await content.getFaq(req.params.id);
  if (!faq) throw notFound();
  res.page(...app('faq-form', { title: faq.question_en, faq, courseRows: await courses.adminList({}), form: { values: faq, errors: {} }, nav: 'admin-faqs' }));
});
async function saveFaq(req, res, id) {
  const courseRows = await courses.adminList({});
  const f = parseFaq(req.body, courseRows.map(c => c.id));
  if (!f.ok) return res.page('pages/admin/faq-form', { title: res.locals.t('admin.faqs.new'), faq: id ? { id } : null, courseRows, form: f, nav: 'admin-faqs' }, { layout: 'layouts/app', status: 422 });
  const saved = await content.saveFaq(id, f.values);
  await audit(null, req, id ? 'faq.update' : 'faq.create', 'faq', saved);
  res.flash('success', 'admin.faqs.saved');
  back(res, '/faqs');
}
router.post('/faqs', (req, res) => saveFaq(req, res, null));
router.post('/faqs/:id', (req, res) => saveFaq(req, res, req.params.id));
router.post('/faqs/:id/delete', (req, res) => attempt(res, '/faqs', async () => {
  await content.deleteFaq(req.params.id);
  await audit(null, req, 'faq.delete', 'faq', req.params.id);
  res.flash('success', 'admin.faqs.deleted');
}));

// ---------------------------------------------------------------- legal pages
const PAGES = ['privacy', 'terms'];
router.get('/pages/:slug', async (req, res) => {
  if (!PAGES.includes(req.params.slug)) throw notFound();
  const versions = await content.pageVersions(req.params.slug);
  res.page(...app('page-form', { title: res.locals.t(`admin.pages.${req.params.slug}`), slug: req.params.slug, versions, nav: `admin-page-${req.params.slug}` }));
});
router.post('/pages/:slug/:locale', (req, res) => attempt(res, `/pages/${req.params.slug}`, async () => {
  if (!PAGES.includes(req.params.slug) || !['en', 'am'].includes(req.params.locale)) throw notFound();
  const f = new Form(req.body);
  f.text('title', { required: req.params.locale === 'en', max: 160 });
  f.text('body', { required: Boolean(clean(req.body.title)), max: 60000, multiline: true });
  if (!f.ok) throw new AppError(400, Object.values(f.errors)[0]);
  const saved = await content.savePage(req.params.slug, req.params.locale, f.values, req.user.id);
  if (saved) await audit(null, req, 'page.update', 'page', `${req.params.slug}:${req.params.locale}`);
  res.flash(saved ? 'success' : 'info', saved ? 'admin.pages.saved' : 'admin.pages.not_saved_empty');
}));

// ---------------------------------------------------------------- contact messages
router.get('/messages', async (req, res) => {
  const status = ['new', 'read', 'archived'].includes(req.query.status) ? req.query.status : '';
  res.page(...app('messages', { title: res.locals.t('admin.messages.title'), rows: await content.messages({ status }), status, nav: 'admin-messages' }));
});
router.post('/messages/:id/status', (req, res) => attempt(res, '/messages', async () => {
  const f = new Form(req.body);
  const status = f.oneOf('status', ['new', 'read', 'archived']);
  if (!f.ok) throw new AppError(400, 'validation.invalid');
  await content.setMessageStatus(req.params.id, status);
}));

// ---------------------------------------------------------------- learning oversight (Phase 2)
router.get('/learning', async (req, res) => {
  const courseId = isUuid(req.query.course) ? req.query.course : '';
  const cf = col => (courseId ? `and ${col} = $1` : '');
  const params = courseId ? [courseId] : [];
  const [figures, toReview, attemptsToReview, attendance, upcoming, courseRows] = await Promise.all([
    db.one(`select
      (select count(*) from academy.enrollments e where e.status = 'active' ${cf('e.course_id')})::int as learners,
      (select count(*) from academy.lessons l join academy.course_modules m on m.id = l.module_id where l.status = 'published' and m.status = 'published' ${cf('l.course_id')})::int as lessons,
      (select count(*) from academy.lesson_progress p where true ${cf('p.course_id')})::int as completions,
      (select count(*) from academy.submissions s where s.status in ('submitted', 'under_review') ${cf('s.course_id')})::int as to_review,
      (select count(*) from academy.exercise_attempts a where a.status = 'needs_review' ${cf('a.course_id')})::int as attempts_to_review,
      (select count(*) from academy.class_sessions s join academy.cohorts co on co.id = s.cohort_id
         where s.status <> 'cancelled' and s.starts_at between now() and now() + interval '7 days' ${cf('co.course_id')})::int as sessions_week,
      (select round(100.0 * count(*) filter (where a.status in ('present', 'late')) / nullif(count(*), 0)) from academy.attendance a
         join academy.class_sessions s on s.id = a.session_id join academy.cohorts co on co.id = s.cohort_id
         where s.starts_at > now() - interval '30 days' ${cf('co.course_id')})::int as attendance_rate`, params),
    db.many(`select s.id, s.status, s.submitted_at, s.is_late, u.full_name, a.title_en, co.name as cohort_name from academy.submissions s
      join academy.users u on u.id = s.user_id join academy.assignments a on a.id = s.assignment_id join academy.enrollments e on e.id = s.enrollment_id
      join academy.cohorts co on co.id = e.cohort_id where s.status in ('submitted', 'under_review') ${cf('s.course_id')} order by s.submitted_at limit 25`, params),
    db.many(`select a.id, a.submitted_at, u.full_name, x.title_en from academy.exercise_attempts a join academy.users u on u.id = a.user_id
      join academy.exercises x on x.id = a.exercise_id where a.status = 'needs_review' ${cf('a.course_id')} order by a.submitted_at limit 25`, params),
    db.many(`select co.id, co.name, en.title as course_title,
        count(a.*) filter (where a.status in ('present', 'late'))::int as attended, count(a.*)::int as marked,
        (select count(*) from academy.class_sessions s2 where s2.cohort_id = co.id and s2.status <> 'cancelled' and s2.starts_at <= now())::int as held
      from academy.cohorts co left join academy.course_translations en on en.course_id = co.course_id and en.locale = 'en'
      left join academy.class_sessions s on s.cohort_id = co.id left join academy.attendance a on a.session_id = s.id
      where co.status in ('planned', 'active') ${cf('co.course_id')} group by co.id, co.name, en.title order by co.starts_on nulls last`, params),
    db.many(`select s.id, s.starts_at, s.ends_at, s.status, s.title, co.name as cohort_name, en.title as course_title from academy.class_sessions s
      join academy.cohorts co on co.id = s.cohort_id left join academy.course_translations en on en.course_id = co.course_id and en.locale = 'en'
      where s.ends_at >= now() and s.status <> 'cancelled' ${cf('co.course_id')} order by s.starts_at limit 10`, params),
    courses.adminList({}),
  ]);
  res.page(...app('learning', { title: res.locals.t('admin.learning.title'), figures, toReview, attemptsToReview, attendance, upcoming, courseRows, courseId, nav: 'admin-learning' }));
});

// ---------------------------------------------------------------- audit log
const auditFilters = q => {
  const d = v => (/^\d{4}-\d{2}-\d{2}$/.test(clean(v)) ? clean(v) : '');
  return { action: clean(q.action).replace(/[^a-z_.]/g, '').slice(0, 60), actor: clean(q.actor).slice(0, 80), entity: clean(q.entity).slice(0, 80), from: d(q.from), to: d(q.to) };
};
router.get('/audit', async (req, res) => {
  const page = pageNum(req.query.page);
  const filters = auditFilters(req.query);
  const rows = await auditList({ page, ...filters });
  res.page(...app('audit', { title: res.locals.t('admin.audit.title'), rows: rows.slice(0, 50), hasNext: rows.length > 50, page, filters, nav: 'admin-audit' }));
});
router.get('/audit.csv', async (req, res) => {
  const filters = auditFilters(req.query);
  const rows = await require('../services/audit').exportRows(filters);
  await audit(null, req, 'report.export', 'report', 'audit', filters);
  res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="eagle-labs-audit-log.csv"' });
  res.send(require('../services/analytics').csv(rows, [['ID', 'id'], ['When', 'created_at'], ['Actor', 'actor_email'], ['Action', 'action'], ['Entity', 'entity_type'],
    ['Entity ID', 'entity_id'], ['Detail', r => (r.detail ? JSON.stringify(r.detail) : '')]]));
});

router.use(require('./admin-business'));

module.exports = router;
