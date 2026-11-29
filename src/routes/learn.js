'use strict';
// Student learning environment. Every route checks, on the server, that the signed-in user has an ACTIVE (or completed)
// enrollment in the course. Instructors and admins who manage the course may open it in preview mode (they see drafts,
// and nothing is recorded for them).
const express = require('express');
const db = require('../db');
const access = require('../services/access');
const curriculum = require('../services/curriculum');
const assignments = require('../services/assignments');
const exercises = require('../services/exercises');
const classes = require('../services/classes');
const notifications = require('../services/notifications');
const storage = require('../services/storage');
const ratelimit = require('../services/ratelimit');
const { Form, isUuid } = require('../lib/validate');
const { AppError, forbidden, notFound } = require('../lib/errors');
const { multipart } = require('../lib/multipart');
const { render, embedUrl } = require('../lib/markdown');
const { extOf } = require('../lib/filetypes');
const { requireUser } = require('../middleware/auth');
const { noStore } = require('../middleware/security');

const router = express.Router();
router.use(['/learn', '/files', '/submission-files', '/notifications', '/playground'], noStore, requireUser);

const page = (res, view, data) => res.page(`pages/learn/${view}`, data, { layout: 'layouts/app' });

// Loads the course and the learner's access: { course, enrollment, preview }.
async function courseAccess(req) {
  const course = await access.courseBySlug(req.params.slug);
  const enrollment = await access.learningEnrollment(req.user.id, course.id);
  if (enrollment) return { course, enrollment, preview: false };
  if (await access.canManageCourse(req.user, course.id)) return { course, enrollment: null, preview: true };
  throw new AppError(403, 'learn.not_enrolled');
}

// ---------------------------------------------------------------- My courses
router.get('/learn', async (req, res) => {
  const list = await access.learningEnrollments(req.user.id);
  for (const c of list) {
    c.progress = await curriculum.progress(c.enrollment_id, c.course_id);
    c.next = (await classes.upcomingFor([c.cohort_id], { limit: 1 }))[0] || null;
    c.instructors = await db.many(`select u.full_name from academy.course_instructors ci join academy.users u on u.id = ci.user_id where ci.course_id = $1 order by ci.role, u.full_name`, [c.course_id]);
  }
  page(res, 'courses', { title: res.locals.t('learn.my_courses'), list, nav: 'learn' });
});

// ---------------------------------------------------------------- Course home
router.get('/learn/:slug', async (req, res) => {
  const { course, enrollment, preview } = await courseAccess(req);
  // Students only see modules that have something to open; staff previewing see the whole structure.
  const modules = (await curriculum.outline(course.id, { publishedOnly: !preview })).filter(m => preview || m.lessons.length);
  const prog = enrollment ? await curriculum.progress(enrollment.id, course.id) : null;
  const [assignmentList, sessions, announcements, resources] = await Promise.all([
    enrollment ? assignments.forStudent(enrollment) : assignments.listForCourse(course.id),
    enrollment ? classes.upcomingFor([enrollment.cohort_id], { limit: 5 }) : Promise.resolve([]),
    classes.announcementsForStudent(req.user.id, { courseId: course.id, limit: 5 }),
    curriculum.resourcesFor('course', course.id, { publishedOnly: !preview }),
  ]);
  const exerciseList = await exercises.listForCourse(course.id, { publishedOnly: !preview });
  page(res, 'course', { title: req.lang === 'am' ? course.title_am : course.title_en, course, enrollment, preview, modules, prog, assignmentList, exerciseList, sessions, announcements, resources, nav: 'learn' });
});

// ---------------------------------------------------------------- Lessons
router.get('/learn/:slug/lessons/:lessonId', async (req, res) => {
  if (!isUuid(req.params.lessonId)) throw notFound();
  const { course, enrollment, preview } = await courseAccess(req);
  const lesson = preview ? await curriculum.getLesson(req.params.lessonId) : await curriculum.lessonForStudent(course.id, req.params.lessonId);
  if (lesson.course_id !== course.id) throw notFound();
  const sequence = preview ? (await curriculum.outline(course.id)).flatMap(m => m.lessons) : await curriculum.publishedSequence(course.id);
  const i = sequence.findIndex(l => l.id === lesson.id);
  const prog = enrollment ? await curriculum.progress(enrollment.id, course.id) : null;
  if (enrollment) await curriculum.recordView(enrollment.id, lesson.id);
  const [resources, lessonExercises, lessonAssignments] = await Promise.all([
    curriculum.resourcesFor('lesson', lesson.id, { publishedOnly: !preview }),
    db.many(`select id, title_en, title_am, mode, difficulty from academy.exercises where lesson_id = $1 ${preview ? '' : `and status = 'published'`} order by created_at`, [lesson.id]),
    db.many(`select id, title_en, title_am, submission_type from academy.assignments where lesson_id = $1 ${preview ? '' : `and status = 'published'`} order by created_at`, [lesson.id]),
  ]);
  const body = req.lang === 'am' && lesson.body_am ? lesson.body_am : lesson.body_en;
  const objectives = req.lang === 'am' && lesson.objectives_am.length ? lesson.objectives_am : lesson.objectives_en;
  const blocker = enrollment ? await curriculum.completionBlockers(enrollment.id, lesson) : null;
  page(res, 'lesson', {
    title: res.locals.pick(lesson, 'title'), course, enrollment, preview, lesson, html: render(body), objectives, resources, lessonExercises, lessonAssignments,
    prev: sequence[i - 1] || null, next: sequence[i + 1] || null, position: i + 1, count: sequence.length, prog,
    done: prog ? prog.done.has(lesson.id) : false, blocker,
    video: lesson.video_url ? embedUrl(lesson.video_url) : null, embed: lesson.embed_url ? embedUrl(lesson.embed_url) : null, nav: 'learn',
  });
});

router.post('/learn/:slug/lessons/:lessonId/:action', async (req, res) => {
  if (!isUuid(req.params.lessonId) || !['complete', 'incomplete'].includes(req.params.action)) throw notFound();
  const { course, enrollment } = await courseAccess(req);
  if (!enrollment) throw forbidden();
  const lesson = await curriculum.lessonForStudent(course.id, req.params.lessonId);
  try {
    if (req.params.action === 'complete') await curriculum.completeLesson(enrollment, lesson);
    else await curriculum.uncompleteLesson(enrollment, lesson);
  } catch (err) {
    if (!(err instanceof AppError) || err.status >= 500) throw err;
    res.flash('error', err.key);
  }
  const back = `/learn/${course.slug}/lessons/${lesson.id}`;
  if (req.params.action === 'complete' && req.body.go_next && isUuid(req.body.go_next)) return res.redirect(303, res.locals.href(`/learn/${course.slug}/lessons/${req.body.go_next}`));
  res.redirect(303, res.locals.href(back));
});

// ---------------------------------------------------------------- Assignments
router.get('/learn/:slug/assignments/:id', async (req, res) => {
  if (!isUuid(req.params.id)) throw notFound();
  const { course, enrollment, preview } = await courseAccess(req);
  if (preview) return res.redirect(res.locals.href(`/teach/assignments/${req.params.id}`));
  const a = await assignments.studentView(req.params.id, enrollment);
  const resources = await curriculum.resourcesFor('assignment', a.id, { publishedOnly: true });
  page(res, 'assignment', { title: res.locals.pick(a, 'title'), course, enrollment, a, resources, need: assignments.needs(a.submission_type), maxMb: Math.min(a.max_file_mb, storage.MAX_UPLOAD_MB),
    instructions: render(res.locals.pick(a, 'instructions')), uploadsEnabled: storage.enabled(),
    feedbackHtml: a.submission?.grade?.feedback ? render(a.submission.grade.feedback) : '', scripts: assignments.needs(a.submission_type).code ? ['/js/editor.bundle.js', '/js/playground.js'] : [], form: { values: { code_body: a.submission?.code_body ?? a.starter_code ?? '' }, errors: {} }, nav: 'learn' });
});

router.post('/learn/:slug/assignments/:id/submit', multipart({ maxFiles: 10 }), async (req, res) => {
  if (!isUuid(req.params.id)) throw notFound();
  const { course, enrollment } = await courseAccess(req);
  if (!enrollment) throw forbidden();
  const f = new Form(req.body);
  f.text('text_body', { max: 50000, multiline: true });
  const code = typeof req.body.code_body === 'string' ? req.body.code_body.replace(/\r\n?/g, '\n').slice(0, 50000) : null;
  f.values.code_body = code && code.trim() ? code : null;
  f.url('link_url');
  if (f.values.link_url && !f.values.link_url.startsWith('https://')) f.fail('link_url', 'validation.url');
  const back = `/learn/${course.slug}/assignments/${req.params.id}`;
  try {
    if (!f.ok) throw new AppError(400, Object.values(f.errors)[0]);
    await ratelimit.hit('apply_user', `submit:${req.user.id}`);
    const { submission, assignment } = await assignments.submit(req.user, enrollment, req.params.id, f.values, req.files || []);
    const teachers = await notifications.cohortTeacherIds(enrollment.cohort_id);
    await notifications.notify(teachers, {
      kind: 'submission.new', link: `/teach/submissions/${submission.id}`,
      build: t => ({ title: t('notify.submission_new', { name: req.user.full_name, title: assignment.title_en }), body: null }),
    });
    res.flash('success', submission.version > 1 ? 'assignments.resubmitted' : 'assignments.submitted');
  } catch (err) {
    if (!(err instanceof AppError) || err.status >= 500 && err.status !== 503) throw err;
    res.flash('error', err.key, err.vars);
  }
  res.redirect(303, res.locals.href(back));
});

// ---------------------------------------------------------------- Exercises
router.get('/learn/:slug/exercises/:id', async (req, res) => {
  if (!isUuid(req.params.id)) throw notFound();
  const { course, enrollment, preview } = await courseAccess(req);
  const x = await exercises.get(req.params.id);
  if (x.course_id !== course.id || (!preview && x.status !== 'published')) throw notFound();
  const attempts = enrollment ? await exercises.attemptsFor(x.id, enrollment.id) : [];
  const reveal = exercises.mayReveal(x, attempts.length);
  const seed = Number.parseInt(String(enrollment?.id || req.user.id).replace(/-/g, '').slice(0, 7), 16) || 1;
  const questions = x.questions.map(q => ({ ...exercises.publicQuestion(q, { shuffleSeed: seed }), key: reveal ? q.answer : null,
    explanation: reveal ? res.locals.pick(q, 'explanation') : null, fullOptions: q.options }));
  const showAttempt = attempts.find(a => a.id === req.query.attempt) || attempts[0] || null;
  const left = x.max_attempts ? Math.max(0, x.max_attempts - attempts.length) : null;
  const hasCode = x.questions.some(q => q.type === 'code');
  page(res, 'exercise', { title: res.locals.pick(x, 'title'), course, enrollment, preview, x, questions, attempts, showAttempt, reveal, left,
    instructions: render(res.locals.pick(x, 'instructions')), hasCode, renderText: render, scripts: hasCode ? ['/js/editor.bundle.js', '/js/playground.js'] : [], nav: 'learn' });
});

router.post('/learn/:slug/exercises/:id/attempt', async (req, res) => {
  if (!isUuid(req.params.id)) throw notFound();
  const { course, enrollment } = await courseAccess(req);
  if (!enrollment) throw forbidden();
  let attemptId = '';
  try {
    await ratelimit.hit('apply_user', `exercise:${req.user.id}`);
    const a = await exercises.submitAttempt(req.user, enrollment, req.params.id, req.body);
    attemptId = a.id;
    res.flash(a.status === 'needs_review' ? 'info' : 'success', a.status === 'needs_review' ? 'exercises.submitted_review' : 'exercises.submitted');
  } catch (err) {
    if (!(err instanceof AppError) || err.status >= 500) throw err;
    res.flash('error', err.key, err.vars);
  }
  res.redirect(303, res.locals.href(`/learn/${course.slug}/exercises/${req.params.id}${attemptId ? `?attempt=${attemptId}#result` : ''}`));
});

// ---------------------------------------------------------------- Classes, attendance, recordings
router.get('/learn/:slug/classes', async (req, res) => {
  const { course, enrollment, preview } = await courseAccess(req);
  if (preview) return res.redirect(res.locals.href('/teach/schedule'));
  const sessions = await classes.forCohort(enrollment.cohort_id);
  const attendance = await classes.attendanceForEnrollment(enrollment.id);
  const sessionResources = sessions.length
    ? await db.many(`select * from academy.materials where session_id = any($1::uuid[]) and status = 'published' order by position, created_at`, [sessions.map(s => s.id)]) : [];
  for (const s of sessions) s.resources = sessionResources.filter(r => r.session_id === s.id);
  page(res, 'classes', { title: res.locals.t('learn.classes'), course, enrollment, preview: false, sessions, attendance, nav: 'learn' });
});

// ---------------------------------------------------------------- Resources library
router.get('/learn/:slug/resources', async (req, res) => {
  const { course, enrollment, preview } = await courseAccess(req);
  const rows = await db.many(
    `select m.*, l.title_en as lesson_title_en, l.title_am as lesson_title_am, l.id as l_id, md.title_en as module_title_en, md.title_am as module_title_am,
            a.title_en as assignment_title_en, s.starts_at as session_starts_at
       from academy.materials m
       left join academy.lessons l on l.id = m.lesson_id
       left join academy.course_modules md on md.id = coalesce(m.module_id, l.module_id)
       left join academy.assignments a on a.id = m.assignment_id
       left join academy.class_sessions s on s.id = m.session_id
      where (m.course_id = $1 or l.course_id = $1 or a.course_id = $1 or md.course_id = $1 ${enrollment ? 'or s.cohort_id = $2' : ''})
        ${preview ? '' : `and m.status = 'published' and m.visibility = 'enrolled'
        and (m.lesson_id is null or (l.status = 'published' and md.status = 'published'))
        and (m.assignment_id is null or a.status = 'published') and (m.session_id is null or s.cohort_id = $2)`}
      order by m.kind, m.created_at desc`, enrollment ? [course.id, enrollment.cohort_id] : [course.id]);
  page(res, 'resources', { title: res.locals.t('learn.resources'), course, enrollment, preview, rows, nav: 'learn' });
});

// ---------------------------------------------------------------- File downloads (permission-checked every time)
async function mayAccessResource(user, r) {
  const courseId = await curriculum.resourceCourseId(r);
  if (!courseId) return false;
  if (await access.canManageCourse(user, courseId)) return true;
  if (r.session_id || r.cohort_id) {
    const cohortId = r.cohort_id || (await db.one(`select cohort_id from academy.class_sessions where id = $1`, [r.session_id]))?.cohort_id;
    if (await access.canTeachCohort(user, cohortId)) return true;
    if (r.status !== 'published' || r.visibility !== 'enrolled') return false;
    return Boolean(await db.one(`select 1 as ok from academy.enrollments where user_id = $1 and cohort_id = $2 and status in ('active', 'completed')`, [user.id, cohortId]));
  }
  if (r.status !== 'published' || r.visibility !== 'enrolled') return false;
  const enr = await access.learningEnrollment(user.id, courseId);
  if (!enr) return false;
  if (r.lesson_id) return Boolean(await db.one(`select 1 as ok from academy.lessons l join academy.course_modules m on m.id = l.module_id where l.id = $1 and l.status = 'published' and m.status = 'published'`, [r.lesson_id]));
  if (r.module_id) return Boolean(await db.one(`select 1 as ok from academy.course_modules where id = $1 and status = 'published'`, [r.module_id]));
  if (r.assignment_id) return Boolean(await db.one(`select 1 as ok from academy.assignments where id = $1 and status = 'published'`, [r.assignment_id]));
  return true;
}

router.get('/files/:id', async (req, res) => {
  if (!isUuid(req.params.id)) throw notFound();
  const r = await curriculum.getResource(req.params.id);
  if (!(await mayAccessResource(req.user, r))) throw notFound(); // 404, not 403: do not confirm that a private file exists
  if (r.kind !== 'file' || !r.storage_path) return res.redirect(r.url);
  // Only types that cannot carry scripts are shown in the browser; everything else downloads.
  const inline = ['pdf', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'mp4', 'mp3'].includes(extOf(r.original_name || ''));
  await storage.send(res, r.storage_path, { mime: r.mime_type, name: r.original_name || 'file', inline });
});

router.get('/submission-files/:id', async (req, res) => {
  if (!isUuid(req.params.id)) throw notFound();
  const f = await assignments.fileForDownload(req.params.id);
  const allowed = f.user_id === req.user.id || await access.canManageCourse(req.user, f.course_id) || await access.canTeachCohort(req.user, f.cohort_id);
  if (!allowed) throw notFound();
  await storage.send(res, f.storage_path, { mime: f.mime_type, name: f.original_name, inline: false });
});

// ---------------------------------------------------------------- Notifications
router.get('/notifications', async (req, res) => {
  const list = await notifications.list(req.user.id, { limit: 100 });
  page(res, 'notifications', { title: res.locals.t('notify.title'), list, nav: 'notifications' });
});
router.get('/notifications/:id/open', async (req, res) => {
  if (!isUuid(req.params.id)) throw notFound();
  const n = await db.one(`select link from academy.notifications where id = $1 and user_id = $2`, [req.params.id, req.user.id]);
  if (!n) throw notFound();
  await notifications.markRead(req.user.id, req.params.id);
  res.redirect(n.link && /^\/(en|am)\//.test(n.link) ? n.link : res.locals.href('/notifications'));
});
router.post('/notifications/read-all', async (req, res) => {
  await notifications.markAllRead(req.user.id);
  res.redirect(303, res.locals.href('/notifications'));
});

// ---------------------------------------------------------------- Free Python practice
router.get('/playground', (req, res) => {
  page(res, 'playground', { title: res.locals.t('playground.title'), scripts: ['/js/editor.bundle.js', '/js/playground.js'], nav: 'playground' });
});

module.exports = router;
module.exports.mayAccessResource = mayAccessResource;
