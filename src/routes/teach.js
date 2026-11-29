'use strict';
// Teaching environment for instructors (and administrators): overview, schedule, cohorts, class sessions, attendance,
// grading, exercise reviews, announcements, student progress and the instructor's own profile.
// Content building (modules, lessons, assignments, exercises) lives in builder.js, mounted on the same /teach path.
const express = require('express');
const db = require('../db');
const users = require('../services/users');
const access = require('../services/access');
const curriculum = require('../services/curriculum');
const assignments = require('../services/assignments');
const exercises = require('../services/exercises');
const classes = require('../services/classes');
const storage = require('../services/storage');
const notifications = require('../services/notifications');
const { cohortsFor } = require('../services/courses');
const { audit } = require('../services/audit');
const { Form, clean, isUuid } = require('../lib/validate');
const { AppError, notFound } = require('../lib/errors');
const { render } = require('../lib/markdown');
const { requireRole } = require('../middleware/auth');
const { noStore } = require('../middleware/security');

const router = express.Router();
router.use(noStore, requireRole('instructor', 'admin'));
for (const p of ['cohortId', 'sessionId', 'submissionId', 'attemptId', 'enrollmentId', 'announcementId']) router.param(p, (req, res, next, id) => (isUuid(id) ? next() : next(notFound())));
router.use(require('./builder'));

const view = (res, name, data, status = 200) => res.page(`pages/teach/${name}`, data, { layout: 'layouts/app', status });
const back = (res, path) => res.redirect(303, res.locals.href(`/teach${path}`));
async function attempt(res, path, fn) {
  try { await fn(); } catch (err) {
    if (!(err instanceof AppError) || err.status >= 500) throw err;
    res.flash('error', err.key, err.vars);
  }
  back(res, path);
}

async function taughtCohorts(user) {
  const ids = await access.taughtCohortIds(user);
  if (!ids.length) return [];
  const courseIds = (await db.many(`select distinct course_id from academy.cohorts where id = any($1::uuid[])`, [ids])).map(r => r.course_id);
  const list = (await cohortsFor(courseIds, { publicOnly: false })).filter(c => ids.includes(c.id));
  const titles = await db.many(`select c.id, c.slug, en.title as title_en, coalesce(nullif(am.title, ''), en.title) as title_am from academy.courses c
    left join academy.course_translations en on en.course_id = c.id and en.locale = 'en' left join academy.course_translations am on am.course_id = c.id and am.locale = 'am'
    where c.id = any($1::uuid[])`, [courseIds]);
  const counts = await db.many(`select cohort_id, count(*)::int as n from academy.enrollments where cohort_id = any($1::uuid[]) and status in ('active', 'completed') group by cohort_id`, [ids]);
  for (const c of list) { c.course = titles.find(t => t.id === c.course_id); c.learners = counts.find(x => x.cohort_id === c.id)?.n || 0; }
  return list;
}

// Cohorts of one course whose work this user may see: all of them for course managers, otherwise the ones they teach.
// Someone with neither gets a 404, so even the existence of the work is not revealed.
async function cohortsOfCourseFor(user, courseId) {
  const all = (await db.many(`select id from academy.cohorts where course_id = $1`, [courseId])).map(r => r.id);
  if (await access.canManageCourse(user, courseId)) return all;
  const mine = new Set(await access.taughtCohortIds(user));
  const ids = all.filter(id => mine.has(id));
  if (!ids.length) throw notFound();
  return ids;
}

// ---------------------------------------------------------------- overview
router.get('/', async (req, res) => {
  const [courses, cohorts] = await Promise.all([access.managedCourses(req.user), taughtCohorts(req.user)]);
  const ids = cohorts.map(c => c.id);
  const [upcoming, pending, reviews, activity] = await Promise.all([
    classes.upcomingFor(ids, { limit: 6 }),
    assignments.pendingReview(ids, 8),
    db.many(`select a.id, a.submitted_at, u.full_name, x.title_en from academy.exercise_attempts a join academy.enrollments e on e.id = a.enrollment_id
      join academy.users u on u.id = a.user_id join academy.exercises x on x.id = a.exercise_id where a.status = 'needs_review' and e.cohort_id = any($1::uuid[])
      order by a.submitted_at limit 8`, [ids]),
    db.many(`select * from (
        select 'submission' as kind, s.submitted_at as at, u.full_name, a.title_en as title, s.id from academy.submissions s join academy.users u on u.id = s.user_id
          join academy.assignments a on a.id = s.assignment_id join academy.enrollments e on e.id = s.enrollment_id where e.cohort_id = any($1::uuid[])
        union all
        select 'lesson', p.completed_at, u.full_name, l.title_en, l.id from academy.lesson_progress p join academy.enrollments e on e.id = p.enrollment_id
          join academy.users u on u.id = e.user_id join academy.lessons l on l.id = p.lesson_id where e.cohort_id = any($1::uuid[])
      ) x order by at desc limit 10`, [ids]),
  ]);
  const students = cohorts.reduce((n, c) => n + c.learners, 0);
  view(res, 'index', { title: res.locals.t('teach.title'), courses, cohorts, upcoming, pending, reviews, activity, students, nav: 'teach' });
});

// ---------------------------------------------------------------- schedule (agenda by week)
router.get('/schedule', async (req, res) => {
  const cohorts = await taughtCohorts(req.user);
  const week = /^\d{4}-\d{2}-\d{2}$/.test(req.query.week || '') ? req.query.week : null;
  const start = week ? new Date(`${week}T00:00:00+03:00`) : (() => { const d = new Date(Date.now() + 3 * 3600e3); d.setUTCHours(0, 0, 0, 0); d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7)); return new Date(d.getTime() - 3 * 3600e3); })();
  const end = new Date(start.getTime() + 7 * 24 * 3600e3);
  const sessions = await classes.inRange(cohorts.map(c => c.id), start.toISOString(), end.toISOString());
  for (const s of sessions) s.cohort = cohorts.find(c => c.id === s.cohort_id);
  const iso = d => new Date(d.getTime() + 3 * 3600e3).toISOString().slice(0, 10);
  const days = Array.from({ length: 7 }, (_, i) => { const d = new Date(start.getTime() + i * 24 * 3600e3); return { iso: iso(d), sessions: sessions.filter(s => iso(new Date(s.starts_at)) === iso(d)) }; });
  view(res, 'schedule', { title: res.locals.t('teach.schedule'), days, prevWeek: iso(new Date(start.getTime() - 7 * 24 * 3600e3)), nextWeek: iso(end), weekStart: iso(start), nav: 'teach-schedule' });
});

// ---------------------------------------------------------------- cohort hub
router.get('/cohorts/:cohortId', async (req, res) => {
  await access.requireCohortTeacher(req.user, req.params.cohortId);
  const [cohort] = (await taughtCohortsById(req.params.cohortId));
  const [sessions, summary, students, announcements, assignmentList] = await Promise.all([
    classes.forCohort(cohort.id),
    classes.attendanceSummary(cohort.id),
    db.many(`select e.id as enrollment_id, e.status, u.id as user_id, u.full_name, u.email from academy.enrollments e join academy.users u on u.id = e.user_id
             where e.cohort_id = $1 and e.status in ('active', 'completed') order by u.full_name`, [cohort.id]),
    db.many(`select * from academy.announcements where status = 'published' and (cohort_id = $1 or (scope = 'course' and course_id = $2)) order by published_at desc limit 20`, [cohort.id, cohort.course_id]),
    assignments.listForCourse(cohort.course_id, { publishedOnly: true }),
  ]);
  const progressBy = await curriculum.progressMany(students.map(s => s.enrollment_id), cohort.course_id);
  for (const s of students) s.progress = progressBy.get(s.enrollment_id);
  view(res, 'cohort', { title: cohort.name, cohort, sessions, summary, students, announcements, assignmentList, nav: 'teach' });
});
async function taughtCohortsById(id) {
  const c = await db.one(`select co.*, en.title as course_title, c.slug as course_slug from academy.cohorts co join academy.courses c on c.id = co.course_id
    left join academy.course_translations en on en.course_id = c.id and en.locale = 'en' where co.id = $1`, [id]);
  if (!c) throw notFound();
  c.slots = await db.many(`select * from academy.cohort_schedule_slots where cohort_id = $1 order by weekday, start_time`, [id]);
  return [c];
}

router.post('/cohorts/:cohortId/sessions/generate', async (req, res) => {
  await access.requireCohortTeacher(req.user, req.params.cohortId);
  await attempt(res, `/cohorts/${req.params.cohortId}#sessions`, async () => {
    const n = await classes.generateFromSchedule(req.params.cohortId, req.user.id);
    await audit(null, req, 'sessions.generate', 'cohort', req.params.cohortId, { created: n });
    res.flash('success', 'classes.generated', { n });
  });
});

function sessionForm(body) {
  const f = new Form(body);
  f.text('title', { max: 160 }); f.text('description', { max: 4000, multiline: true });
  f.date('date', { required: true }); f.time('start', { required: true }); f.time('end', { required: true });
  if (f.values.start && f.values.end && f.values.end <= f.values.start) f.fail('end', 'admin.cohorts.bad_slot');
  f.url('meeting_url');
  if (f.values.meeting_url && !f.values.meeting_url.startsWith('https://')) f.fail('meeting_url', 'validation.url');
  f.text('location', { max: 200 });
  return f;
}
router.post('/cohorts/:cohortId/sessions', async (req, res) => {
  await access.requireCohortTeacher(req.user, req.params.cohortId);
  await attempt(res, `/cohorts/${req.params.cohortId}#sessions`, async () => {
    const f = sessionForm(req.body);
    if (!f.ok) throw new AppError(400, Object.values(f.errors)[0]);
    const v = { ...f.values, starts_at: await classes.toInstant(f.values.date, f.values.start), ends_at: await classes.toInstant(f.values.date, f.values.end) };
    const id = await classes.create(req.params.cohortId, v, req.user.id);
    await audit(null, req, 'session.create', 'session', id);
    res.flash('success', 'classes.created');
  });
});

// ---------------------------------------------------------------- session page: details, status, attendance, recordings
async function sessionGuard(req) {
  const s = await classes.get(req.params.sessionId);
  await access.requireCohortTeacher(req.user, s.cohort_id);
  return s;
}
async function sessionPage(req, res, s, form, status = 200) {
  const local = { start: await classes.toLocal(s.starts_at), end: await classes.toLocal(s.ends_at) };
  const [rosterRows, history, resources] = await Promise.all([classes.roster(s.id), classes.attendanceHistory(s.id), curriculum.resourcesFor('session', s.id)]);
  const values = form ? form.values : { title: s.title, description: s.description, date: local.start.date, start: local.start.time, end: local.end.time, meeting_url: s.meeting_url, location: s.location };
  view(res, 'session', { title: res.locals.t('classes.session'), s, roster: rosterRows, history, resources, form: form || { values, errors: {} }, statuses: classes.ATTENDANCE, maxMb: storage.MAX_UPLOAD_MB, uploadsEnabled: storage.enabled(), nav: 'teach-schedule' }, status);
}
router.get('/sessions/:sessionId', async (req, res) => sessionPage(req, res, await sessionGuard(req)));

router.post('/sessions/:sessionId', async (req, res) => {
  const s = await sessionGuard(req);
  const f = sessionForm(req.body);
  if (!f.ok) return sessionPage(req, res, s, f, 422);
  try {
    const result = await classes.update(s.id, { ...f.values, starts_at: await classes.toInstant(f.values.date, f.values.start), ends_at: await classes.toInstant(f.values.date, f.values.end) });
    await audit(null, req, result.moved ? 'session.reschedule' : 'session.update', 'session', s.id);
    if (result.moved) {
      await notifications.notify(await notifications.cohortStudentIds(s.cohort_id), {
        kind: 'session.rescheduled', link: `/learn/${(await db.one(`select slug from academy.courses where id = $1`, [s.course_id])).slug}/classes`, email: true,
        build: t => ({ title: t('notify.session_rescheduled', { date: f.values.date, time: f.values.start }), body: t('notify.session_rescheduled_body', { cohort: s.cohort_name }) }),
      });
    }
    res.flash('success', result.moved ? 'classes.rescheduled' : 'builder.saved');
  } catch (err) { if (!(err instanceof AppError)) throw err; res.flash('error', err.key); }
  back(res, `/sessions/${s.id}`);
});

router.post('/sessions/:sessionId/status', async (req, res) => {
  const s = await sessionGuard(req);
  await attempt(res, `/sessions/${s.id}`, async () => {
    const f = new Form(req.body);
    const status = f.oneOf('status', ['scheduled', 'in_progress', 'completed', 'cancelled']);
    const reason = f.text('reason', { max: 1000, multiline: true });
    if (!f.ok) throw new AppError(400, 'validation.invalid');
    await classes.setStatus(s.id, status, reason);
    await audit(null, req, `session.${status}`, 'session', s.id);
    if (status === 'cancelled' && s.status !== 'cancelled') {
      await notifications.notify(await notifications.cohortStudentIds(s.cohort_id), {
        kind: 'session.cancelled', link: `/learn/${(await db.one(`select slug from academy.courses where id = $1`, [s.course_id])).slug}/classes`, email: true,
        build: (t, locale) => ({ title: t('notify.session_cancelled', { date: res.locals.date(s.starts_at) }), body: reason || t('notify.session_cancelled_body', { cohort: s.cohort_name }) }),
      });
    }
    res.flash('success', `classes.status_${status}`);
  });
});

router.post('/sessions/:sessionId/attendance', async (req, res) => {
  const s = await sessionGuard(req);
  await attempt(res, `/sessions/${s.id}#attendance`, async () => {
    const roster = await classes.roster(s.id);
    const marks = roster.map(r => ({ enrollmentId: r.enrollment_id, status: clean(req.body[`status_${r.enrollment_id}`]), note: clean(req.body[`note_${r.enrollment_id}`]).slice(0, 500) || null }))
      .filter(m => m.status);
    const changed = await classes.markAttendance(req.user, s.id, marks);
    await audit(null, req, 'attendance.mark', 'session', s.id, { changed });
    res.flash('success', 'classes.attendance_saved', { n: changed });
  });
});

// ---------------------------------------------------------------- assignments: submissions and grading
router.get('/assignments/:assignmentId/submissions', async (req, res, next) => {
  if (!isUuid(req.params.assignmentId)) return next(notFound());
  const a = await assignments.get(req.params.assignmentId);
  const cohortIds = await cohortsOfCourseFor(req.user, a.course_id);
  const rows = await assignments.submissionsFor(a.id, cohortIds);
  view(res, 'submissions', { title: a.title_en, a, rows, nav: 'teach' });
});

async function submissionGuard(req) {
  const s = await assignments.submissionForStaff(req.params.submissionId);
  if (!(await access.canManageCourse(req.user, s.course_id)) && !(await access.canTeachCohort(req.user, s.cohort_id))) throw notFound();
  return s;
}
router.get('/submissions/:submissionId', async (req, res) => {
  const s = await submissionGuard(req);
  view(res, 'submission', { title: s.full_name, s, renderText: render, nav: 'teach' });
});
router.post('/submissions/:submissionId/review', async (req, res) => {
  const s = await submissionGuard(req);
  await attempt(res, `/submissions/${s.id}`, async () => {
    const f = new Form(req.body);
    const action = f.oneOf('action', ['grade', 'request_revision', 'mark_under_review']);
    const score = f.money('score', { max: 1000 });
    const feedback = f.text('feedback', { max: 10000, multiline: true });
    if (!f.ok) throw new AppError(400, Object.values(f.errors)[0]);
    const result = await assignments.review(req.user, s.id, action, { score, feedback });
    await audit(null, req, `submission.${action}`, 'submission', s.id, { score: action === 'grade' ? score : undefined, version: s.version });
    if (action !== 'mark_under_review') {
      const slug = (await db.one(`select slug from academy.courses where id = $1`, [s.course_id])).slug;
      await notifications.notify([s.user_id], {
        kind: action === 'grade' ? 'grade.published' : 'submission.revision', link: `/learn/${slug}/assignments/${s.assignment_id}`, email: true,
        build: t => ({ title: t(action === 'grade' ? 'notify.graded' : 'notify.revision', { title: s.assignment_title }), body: feedback || null }),
      });
    }
    res.flash('success', `assignments.done_${result.status}`);
  });
});

// ---------------------------------------------------------------- exercises: attempts needing review
router.get('/exercises/:exerciseId/attempts', async (req, res, next) => {
  if (!isUuid(req.params.exerciseId)) return next(notFound());
  const x = await exercises.get(req.params.exerciseId);
  const cohortIds = await cohortsOfCourseFor(req.user, x.course_id);
  view(res, 'attempts', { title: x.title_en, x, rows: await exercises.attemptsForStaff(x.id, cohortIds), nav: 'teach' });
});
async function attemptGuard(req) {
  const a = await exercises.attemptForStaff(req.params.attemptId);
  if (!(await access.canManageCourse(req.user, a.course_id)) && !(await access.canTeachCohort(req.user, a.cohort_id))) throw notFound();
  return a;
}
router.get('/attempts/:attemptId', async (req, res) => {
  const a = await attemptGuard(req);
  const x = await exercises.get(a.exercise_id);
  view(res, 'attempt', { title: a.full_name, a, x, nav: 'teach' });
});
router.post('/attempts/:attemptId/review', async (req, res) => {
  const a = await attemptGuard(req);
  await attempt(res, `/attempts/${a.id}`, async () => {
    const points = {};
    for (const [k, v] of Object.entries(req.body)) if (k.startsWith('points_') && isUuid(k.slice(7))) points[k.slice(7)] = String(v).trim() === '' ? null : Number(v);
    const feedback = clean(req.body.feedback).slice(0, 10000) || null;
    await exercises.reviewAttempt(req.user, a.id, points, feedback);
    await audit(null, req, 'attempt.review', 'exercise_attempt', a.id);
    const slug = (await db.one(`select slug from academy.courses where id = $1`, [a.course_id])).slug;
    await notifications.notify([a.user_id], { kind: 'exercise.reviewed', link: `/learn/${slug}/exercises/${a.exercise_id}?attempt=${a.id}`,
      build: t => ({ title: t('notify.exercise_reviewed', { title: a.exercise_title }), body: feedback }) });
    res.flash('success', 'exercises.reviewed');
  });
});

// ---------------------------------------------------------------- one student's record in a cohort
router.get('/cohorts/:cohortId/students/:enrollmentId', async (req, res) => {
  await access.requireCohortTeacher(req.user, req.params.cohortId);
  const e = await db.one(`select e.*, u.full_name, u.email, u.phone from academy.enrollments e join academy.users u on u.id = e.user_id
    where e.id = $1 and e.cohort_id = $2 and e.status in ('active', 'completed')`, [req.params.enrollmentId, req.params.cohortId]);
  if (!e) throw notFound();
  const [cohort] = await taughtCohortsById(e.cohort_id);
  const [prog, work, attemptsList, attendance] = await Promise.all([
    curriculum.progress(e.id, e.course_id), assignments.forStudent(e),
    db.many(`select a.id, a.attempt_no, a.score, a.max_score, a.status, a.submitted_at, x.title_en from academy.exercise_attempts a join academy.exercises x on x.id = a.exercise_id
             where a.enrollment_id = $1 order by a.submitted_at desc`, [e.id]),
    classes.attendanceForEnrollment(e.id),
  ]);
  const modules = await curriculum.outline(e.course_id, { publishedOnly: true });
  view(res, 'student', { title: e.full_name, e, cohort, prog, modules, work, attemptsList, attendance, nav: 'teach' });
});

// ---------------------------------------------------------------- announcements
router.get('/announcements', async (req, res) => {
  const courses = await access.managedCourses(req.user);
  const cohorts = await taughtCohorts(req.user);
  const list = await classes.announcementsForStaff(access.isAdmin(req.user) ? {} : { courseIds: [...new Set([...courses.map(c => c.id), ...cohorts.map(c => c.course_id)])] });
  view(res, 'announcements', { title: res.locals.t('announce.title'), courses, cohorts, list, form: { values: { scope: 'cohort' }, errors: {} }, renderText: render, nav: 'teach-announcements' });
});
router.post('/announcements', async (req, res) => {
  await attempt(res, '/announcements', async () => {
    const f = new Form(req.body);
    const scope = f.oneOf('scope', ['global', 'course', 'cohort']);
    f.text('title', { required: true, max: 160 });
    f.text('body', { required: true, max: 8000, multiline: true });
    const target = clean(req.body.target);
    if (!f.ok) throw new AppError(400, Object.values(f.errors)[0]);
    let recipients = [], link = '/dashboard';
    if (scope === 'global') {
      if (!access.isAdmin(req.user)) throw new AppError(403, 'errors.forbidden');
      recipients = (await db.many(`select distinct user_id from academy.enrollments where status = 'active'`)).map(r => r.user_id);
    } else if (scope === 'course') {
      if (!isUuid(target)) throw new AppError(400, 'announce.choose_target');
      await access.requireCourseManager(req.user, target);
      f.values.course_id = target;
      recipients = await notifications.courseStudentIds(target);
      link = `/learn/${(await db.one(`select slug from academy.courses where id = $1`, [target])).slug}`;
    } else {
      if (!isUuid(target)) throw new AppError(400, 'announce.choose_target');
      await access.requireCohortTeacher(req.user, target);
      const co = await db.one(`select co.course_id, c.slug from academy.cohorts co join academy.courses c on c.id = co.course_id where co.id = $1`, [target]);
      Object.assign(f.values, { cohort_id: target, course_id: co.course_id });
      recipients = await notifications.cohortStudentIds(target);
      link = `/learn/${co.slug}`;
    }
    const an = await classes.announce(req.user, f.values);
    await audit(null, req, 'announcement.publish', 'announcement', an.id, { scope });
    const n = await notifications.notify(recipients, { kind: 'announcement', link, email: true, build: () => ({ title: an.title, body: an.body.slice(0, 1500) }) });
    res.flash('success', 'announce.published', { n });
  });
});
router.post('/announcements/:announcementId/archive', async (req, res) => {
  const an = await classes.getAnnouncement(req.params.announcementId);
  if (!access.isAdmin(req.user) && an.created_by !== req.user.id) throw new AppError(403, 'errors.forbidden');
  await classes.archiveAnnouncement(an.id);
  await audit(null, req, 'announcement.archive', 'announcement', an.id);
  back(res, '/announcements');
});

// ---------------------------------------------------------------- instructor's own profile (Phase 1)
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
  f.text('headline_en', { max: 160 }); f.text('headline_am', { max: 160 });
  f.text('bio_en', { max: 4000, multiline: true }); f.text('bio_am', { max: 4000, multiline: true });
  f.url('photo_url');
  if (!f.ok) return profilePage(req, res, f, 422);
  await users.updateInstructorProfile(req.user.id, f.values, { allowPublish: false });
  res.flash('success', 'teach.profile_saved');
  back(res, '/profile');
});

module.exports = router;
