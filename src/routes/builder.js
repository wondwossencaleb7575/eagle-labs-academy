'use strict';
// Course content builder (instructors for their assigned courses; administrators for all courses):
// modules, lessons, resources, assignments and exercises. Mounted under /teach.
const express = require('express');
const db = require('../db');
const access = require('../services/access');
const curriculum = require('../services/curriculum');
const assignments = require('../services/assignments');
const exercises = require('../services/exercises');
const storage = require('../services/storage');
const classes = require('../services/classes');
const notifications = require('../services/notifications');
const coderunner = require('../services/coderunner');
const { audit } = require('../services/audit');
const filetypes = require('../lib/filetypes');
const { Form, clean, isUuid } = require('../lib/validate');
const { AppError, notFound } = require('../lib/errors');
const { multipart } = require('../lib/multipart');
const { render } = require('../lib/markdown');

const router = express.Router();
router.param('courseId', (req, res, next, id) => (isUuid(id) ? next() : next(notFound())));
for (const p of ['moduleId', 'lessonId', 'resourceId', 'assignmentId', 'exerciseId', 'questionId']) router.param(p, (req, res, next, id) => (isUuid(id) ? next() : next(notFound())));

const view = (res, name, data, status = 200) => res.page(`pages/teach/${name}`, data, { layout: 'layouts/app', status });
const back = (res, path) => res.redirect(303, res.locals.href(`/teach${path}`));
async function attempt(res, path, fn) {
  try { await fn(); } catch (err) {
    if (!(err instanceof AppError) || (err.status >= 500 && err.status !== 503)) throw err;
    res.flash('error', err.key, err.vars);
  }
  back(res, path);
}
async function courseOr404(courseId) {
  const c = await db.one(`select c.*, en.title as title_en from academy.courses c left join academy.course_translations en on en.course_id = c.id and en.locale = 'en' where c.id = $1`, [courseId]);
  if (!c) throw notFound();
  return c;
}
const STATUS = ['draft', 'published'];

// ---------------------------------------------------------------- course list and builder
router.get('/courses', async (req, res) => {
  view(res, 'courses', { title: res.locals.t('builder.title'), list: await access.managedCourses(req.user), nav: 'teach-courses' });
});

router.get('/courses/:courseId', async (req, res) => {
  await access.requireCourseManager(req.user, req.params.courseId);
  const course = await courseOr404(req.params.courseId);
  const [modules, assignmentList, exerciseList, resources] = await Promise.all([
    curriculum.outline(course.id), assignments.listForCourse(course.id), exercises.listForCourse(course.id), curriculum.resourcesFor('course', course.id),
  ]);
  view(res, 'builder', { title: course.title_en, course, modules, assignmentList, exerciseList, resources, maxMb: storage.MAX_UPLOAD_MB, uploadsEnabled: storage.enabled(), nav: 'teach-courses' });
});

// ---------------------------------------------------------------- modules
function moduleForm(body) {
  const f = new Form(body);
  f.text('title_en', { required: true, max: 160 }); f.text('title_am', { max: 160 });
  f.text('summary_en', { max: 1000, multiline: true }); f.text('summary_am', { max: 1000, multiline: true });
  return f;
}
router.post('/courses/:courseId/modules', (req, res) => attempt(res, `/courses/${req.params.courseId}`, async () => {
  await access.requireCourseManager(req.user, req.params.courseId);
  const f = moduleForm(req.body);
  if (!f.ok) throw new AppError(400, Object.values(f.errors)[0]);
  const id = await curriculum.createModule(req.params.courseId, f.values);
  await audit(null, req, 'module.create', 'module', id);
  res.flash('success', 'builder.module_created');
}));

async function moduleGuard(req) {
  const m = await curriculum.getModule(req.params.moduleId);
  await access.requireCourseManager(req.user, m.course_id);
  return m;
}
router.post('/modules/:moduleId', async (req, res) => {
  const m = await moduleGuard(req);
  await attempt(res, `/courses/${m.course_id}#module-${m.id}`, async () => {
    const f = moduleForm(req.body);
    if (!f.ok) throw new AppError(400, Object.values(f.errors)[0]);
    await curriculum.updateModule(m.id, f.values);
    res.flash('success', 'builder.saved');
  });
});
router.post('/modules/:moduleId/move', async (req, res) => {
  const m = await moduleGuard(req);
  await curriculum.move('course_modules', 'course_id', m.id, req.body.direction === 'up' ? 'up' : 'down');
  back(res, `/courses/${m.course_id}#module-${m.id}`);
});
router.post('/modules/:moduleId/status', async (req, res) => {
  const m = await moduleGuard(req);
  const status = STATUS.includes(req.body.status) ? req.body.status : 'draft';
  await curriculum.setModuleStatus(m.id, status);
  await audit(null, req, `module.${status}`, 'module', m.id);
  res.flash('success', `builder.module_${status}`);
  back(res, `/courses/${m.course_id}#module-${m.id}`);
});
router.post('/modules/:moduleId/delete', async (req, res) => {
  const m = await moduleGuard(req);
  await attempt(res, `/courses/${m.course_id}`, async () => {
    await curriculum.deleteModule(m.id);
    await audit(null, req, 'module.delete', 'module', m.id);
    res.flash('success', 'builder.deleted');
  });
});

// ---------------------------------------------------------------- lessons
const LESSON_KINDS = ['text', 'video', 'resource', 'embed', 'exercise', 'assignment'];
router.post('/modules/:moduleId/lessons', async (req, res) => {
  const m = await moduleGuard(req);
  const f = new Form(req.body);
  f.text('title_en', { required: true, max: 160 });
  f.oneOf('kind', LESSON_KINDS, { fallback: 'text' });
  if (!f.ok) { res.flash('error', Object.values(f.errors)[0]); return back(res, `/courses/${m.course_id}#module-${m.id}`); }
  const id = await curriculum.createLesson(m.id, f.values, req.user.id);
  await audit(null, req, 'lesson.create', 'lesson', id);
  res.flash('success', 'builder.lesson_created');
  back(res, `/lessons/${id}`);
});

async function lessonGuard(req) {
  const l = await curriculum.getLesson(req.params.lessonId);
  await access.requireCourseManager(req.user, l.course_id);
  return l;
}
async function lessonPage(req, res, lesson, form, status = 200) {
  const [modules, resources, course] = await Promise.all([
    curriculum.outline(lesson.course_id), curriculum.resourcesFor('lesson', lesson.id), courseOr404(lesson.course_id),
  ]);
  const linked = {
    exercises: await db.many(`select id, title_en, status from academy.exercises where lesson_id = $1`, [lesson.id]),
    assignments: await db.many(`select id, title_en, status from academy.assignments where lesson_id = $1`, [lesson.id]),
  };
  const v = form ? form.values : { ...lesson, objectives_en: lesson.objectives_en.join('\n'), objectives_am: lesson.objectives_am.join('\n') };
  view(res, 'lesson-form', { title: lesson.title_en, lesson, course, modules, resources, linked, form: form || { values: v, errors: {} },
    preview: render(lesson.body_en), maxMb: storage.MAX_UPLOAD_MB, uploadsEnabled: storage.enabled(), nav: 'teach-courses' }, status);
}
router.get('/lessons/:lessonId', async (req, res) => lessonPage(req, res, await lessonGuard(req)));

router.post('/lessons/:lessonId', async (req, res) => {
  const lesson = await lessonGuard(req);
  const f = new Form(req.body);
  f.uuid('module_id');
  f.oneOf('kind', LESSON_KINDS);
  f.text('title_en', { required: true, max: 160 }); f.text('title_am', { max: 160 });
  f.text('summary_en', { max: 600, multiline: true }); f.text('summary_am', { max: 600, multiline: true });
  f.text('body_en', { max: 60000, multiline: true }); f.text('body_am', { max: 60000, multiline: true });
  f.lines('objectives_en', { maxItems: 15, maxLen: 300 }); f.lines('objectives_am', { maxItems: 15, maxLen: 300 });
  f.url('video_url'); f.url('embed_url');
  for (const k of ['video_url', 'embed_url']) if (f.values[k] && !f.values[k].startsWith('https://')) f.fail(k, 'validation.url');
  f.int('duration_minutes', { min: 1, max: 600 });
  if (f.values.kind === 'video' && !f.values.video_url) f.fail('video_url', 'validation.required');
  if (f.values.kind === 'embed' && !f.values.embed_url) f.fail('embed_url', 'validation.required');
  if (!f.ok) {
    f.values.objectives_en = clean(req.body.objectives_en); f.values.objectives_am = clean(req.body.objectives_am);
    return lessonPage(req, res, lesson, f, 422);
  }
  await curriculum.updateLesson(lesson.id, f.values);
  await audit(null, req, 'lesson.update', 'lesson', lesson.id);
  res.flash('success', 'builder.saved');
  back(res, `/lessons/${lesson.id}`);
});
router.post('/lessons/:lessonId/move', async (req, res) => {
  const l = await lessonGuard(req);
  await curriculum.move('lessons', 'module_id', l.id, req.body.direction === 'up' ? 'up' : 'down');
  back(res, `/courses/${l.course_id}#lesson-${l.id}`);
});
router.post('/lessons/:lessonId/status', async (req, res) => {
  const l = await lessonGuard(req);
  const status = STATUS.includes(req.body.status) ? req.body.status : 'draft';
  await curriculum.setLessonStatus(l.id, status);
  await audit(null, req, `lesson.${status}`, 'lesson', l.id);
  if (status === 'published' && l.status !== 'published' && l.module_status === 'published') {
    await notifications.notify(await notifications.courseStudentIds(l.course_id), {
      kind: 'lesson.published', link: `/learn/${(await courseOr404(l.course_id)).slug}/lessons/${l.id}`,
      build: (t, locale) => ({ title: t('notify.lesson_published', { title: locale === 'am' && l.title_am ? l.title_am : l.title_en }), body: null }),
    });
  }
  res.flash('success', `builder.lesson_${status}`);
  back(res, req.body.return === 'builder' ? `/courses/${l.course_id}#lesson-${l.id}` : `/lessons/${l.id}`);
});
router.post('/lessons/:lessonId/delete', async (req, res) => {
  const l = await lessonGuard(req);
  try {
    await curriculum.deleteLesson(l.id);
    await audit(null, req, 'lesson.delete', 'lesson', l.id, { title: l.title_en });
    res.flash('success', 'builder.deleted');
    back(res, `/courses/${l.course_id}`);
  } catch (err) {
    if (!(err instanceof AppError)) throw err;
    res.flash('error', err.key, err.vars);
    back(res, `/lessons/${l.id}`);
  }
});

// ---------------------------------------------------------------- resources (course, module, lesson, assignment, session)
async function resourceScope(target, id) {
  if (target === 'course') { await courseOr404(id); return { course_id: id, courseId: id }; }
  if (target === 'module') { const m = await curriculum.getModule(id); return { module_id: id, courseId: m.course_id }; }
  if (target === 'lesson') { const l = await curriculum.getLesson(id); return { lesson_id: id, courseId: l.course_id }; }
  if (target === 'assignment') { const a = await assignments.get(id); return { assignment_id: id, courseId: a.course_id }; }
  if (target === 'session') { const s = await classes.get(id); return { session_id: id, cohort_id: s.cohort_id, courseId: s.course_id, cohortId: s.cohort_id }; }
  throw notFound();
}
async function requireResourceEditor(user, scope) {
  if (scope.cohortId && await access.canTeachCohort(user, scope.cohortId)) return;
  await access.requireCourseManager(user, scope.courseId);
}
const resourceReturn = (target, id, scope) => (target === 'course' ? `/courses/${id}#resources` : target === 'lesson' ? `/lessons/${id}#resources`
  : target === 'assignment' ? `/assignments/${id}#resources` : target === 'session' ? `/sessions/${id}#resources` : `/courses/${scope.courseId}#module-${id}`);

router.post('/resources/:target/:targetId', multipart({ maxFiles: 1 }), async (req, res) => {
  const { target, targetId } = req.params;
  if (!curriculum.TARGETS[target] || !isUuid(targetId)) throw notFound();
  const scope = await resourceScope(target, targetId);
  await requireResourceEditor(req.user, scope);
  await attempt(res, resourceReturn(target, targetId, scope), async () => {
    const f = new Form(req.body);
    f.oneOf('kind', ['file', 'link', 'video', 'recording']);
    f.text('title', { required: true, max: 160 });
    f.text('description', { max: 1000, multiline: true });
    f.oneOf('visibility', ['enrolled', 'instructors'], { fallback: 'enrolled' });
    f.url('url');
    if (!f.ok) throw new AppError(400, Object.values(f.errors)[0]);
    const v = { ...f.values };
    const file = (req.files || [])[0];
    if (file) {
      if (!storage.enabled()) throw new AppError(503, 'uploads.disabled');
      const type = filetypes.identify(file.filename, file.buffer);
      if (!type) throw new AppError(400, 'uploads.bad_type', { name: filetypes.safeName(file.filename), types: filetypes.RESOURCE_TYPES.join(', ') });
      const name = filetypes.safeName(file.filename);
      const stored = await storage.put(`resources/${scope.courseId}`, name, file.buffer, type.mime);
      Object.assign(v, { kind: v.kind === 'recording' ? 'recording' : 'file', bucket: stored.bucket, key: stored.key, mime: type.mime, size: file.size, original_name: name, url: null });
    } else if (!v.url || !v.url.startsWith('https://')) {
      throw new AppError(400, 'builder.resource_needs_file_or_link');
    } else if (v.kind === 'file') v.kind = 'link';
    const id = await curriculum.addResource({ target, id: targetId, ...scope }, v, req.user.id);
    await audit(null, req, 'resource.add', 'resource', id, { target, kind: v.kind });
    res.flash('success', 'builder.resource_added');
  });
});

async function resourceGuard(req) {
  const r = await curriculum.getResource(req.params.resourceId);
  const courseId = await curriculum.resourceCourseId(r);
  const cohortId = r.cohort_id || (r.session_id ? (await classes.get(r.session_id)).cohort_id : null);
  await requireResourceEditor(req.user, { courseId, cohortId });
  const target = r.lesson_id ? ['lesson', r.lesson_id] : r.assignment_id ? ['assignment', r.assignment_id] : r.session_id ? ['session', r.session_id] : r.module_id ? ['module', r.module_id] : ['course', courseId];
  return { r, ret: resourceReturn(target[0], target[1], { courseId }) };
}
router.post('/resources/item/:resourceId/status', async (req, res) => {
  const { r, ret } = await resourceGuard(req);
  await curriculum.setResourceStatus(r.id, STATUS.includes(req.body.status) ? req.body.status : 'draft');
  back(res, ret);
});
router.post('/resources/item/:resourceId/delete', async (req, res) => {
  const { r, ret } = await resourceGuard(req);
  await curriculum.deleteResource(r.id);
  await audit(null, req, 'resource.delete', 'resource', r.id, { title: r.title });
  res.flash('success', 'builder.deleted');
  back(res, ret);
});

// ---------------------------------------------------------------- assignments
function assignmentForm(body) {
  const f = new Form(body);
  f.text('title_en', { required: true, max: 160 }); f.text('title_am', { max: 160 });
  f.text('description_en', { max: 4000, multiline: true }); f.text('description_am', { max: 4000, multiline: true });
  f.text('instructions_en', { max: 20000, multiline: true }); f.text('instructions_am', { max: 20000, multiline: true });
  f.oneOf('submission_type', assignments.TYPES);
  f.money('max_score', { required: true, max: 1000 });
  f.values.allowed_extensions = f.manyOf('allowed_extensions', filetypes.RESOURCE_TYPES);
  f.int('max_files', { required: true, min: 0, max: 10 });
  f.int('max_file_mb', { required: true, min: 1, max: 50 });
  const code = typeof body.starter_code === 'string' ? body.starter_code.replace(/\r\n?/g, '\n').slice(0, 20000) : '';
  f.values.starter_code = code.trim() ? code : null;
  f.bool('allow_resubmission'); f.bool('allow_late');
  const lesson = clean(body.lesson_id);
  f.values.lesson_id = isUuid(lesson) ? lesson : null;
  if (f.values.max_score != null && Number(f.values.max_score) <= 0) f.fail('max_score', 'validation.range');
  return f;
}
async function assignmentPage(req, res, a, course, form, status = 200) {
  const modules = await curriculum.outline(course.id);
  const deadlines = a ? await assignments.deadlines(a.id) : [];
  for (const d of deadlines) if (d.due_at) Object.assign(d, await classes.toLocal(d.due_at));
  const resources = a ? await curriculum.resourcesFor('assignment', a.id) : [];
  const values = form ? form.values : a ? { ...a, max_score: Number(a.max_score) } : { lesson_id: isUuid(req.query.lesson) ? req.query.lesson : null, submission_type: 'text', max_score: 100, max_files: 1, max_file_mb: Math.min(4, storage.MAX_UPLOAD_MB), allow_resubmission: true, allow_late: true, allowed_extensions: [] };
  view(res, 'assignment-form', { title: a ? a.title_en : res.locals.t('assignments.new'), a, course, modules, deadlines, resources, form: form || { values, errors: {} },
    fileTypes: filetypes.RESOURCE_TYPES, maxMb: storage.MAX_UPLOAD_MB, uploadsEnabled: storage.enabled(), nav: 'teach-courses' }, status);
}
router.get('/courses/:courseId/assignments/new', async (req, res) => {
  await access.requireCourseManager(req.user, req.params.courseId);
  await assignmentPage(req, res, null, await courseOr404(req.params.courseId));
});
router.post('/courses/:courseId/assignments', async (req, res) => {
  await access.requireCourseManager(req.user, req.params.courseId);
  const course = await courseOr404(req.params.courseId);
  const f = assignmentForm(req.body);
  if (!f.ok) return assignmentPage(req, res, null, course, f, 422);
  const id = await assignments.save(null, course.id, f.values, req.user.id);
  await audit(null, req, 'assignment.create', 'assignment', id);
  res.flash('success', 'assignments.created');
  back(res, `/assignments/${id}`);
});
async function assignmentGuard(req) {
  const a = await assignments.get(req.params.assignmentId);
  await access.requireCourseManager(req.user, a.course_id);
  return a;
}
router.get('/assignments/:assignmentId', async (req, res) => {
  const a = await assignmentGuard(req);
  await assignmentPage(req, res, a, await courseOr404(a.course_id));
});
router.post('/assignments/:assignmentId', async (req, res) => {
  const a = await assignmentGuard(req);
  const f = assignmentForm(req.body);
  if (!f.ok) return assignmentPage(req, res, a, await courseOr404(a.course_id), f, 422);
  await assignments.save(a.id, a.course_id, f.values, req.user.id);
  await audit(null, req, 'assignment.update', 'assignment', a.id);
  res.flash('success', 'builder.saved');
  back(res, `/assignments/${a.id}`);
});
router.post('/assignments/:assignmentId/deadlines', async (req, res) => {
  const a = await assignmentGuard(req);
  await attempt(res, `/assignments/${a.id}#deadlines`, async () => {
    const rows = await assignments.deadlines(a.id);
    for (const row of rows) {
      const date = clean(req.body[`due_date_${row.cohort_id}`]), time = clean(req.body[`due_time_${row.cohort_id}`]) || '23:59';
      if (date && (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time))) throw new AppError(400, 'validation.date');
      await assignments.setDeadline(a.id, row.cohort_id, date ? await classes.toInstant(date, time) : null);
    }
    await audit(null, req, 'assignment.deadlines', 'assignment', a.id);
    res.flash('success', 'builder.saved');
  });
});
router.post('/assignments/:assignmentId/status', async (req, res) => {
  const a = await assignmentGuard(req);
  const status = STATUS.includes(req.body.status) ? req.body.status : 'draft';
  await assignments.setStatus(a.id, status);
  await audit(null, req, `assignment.${status}`, 'assignment', a.id);
  if (status === 'published' && a.status !== 'published') {
    const slug = (await courseOr404(a.course_id)).slug;
    await notifications.notify(await notifications.courseStudentIds(a.course_id), {
      kind: 'assignment.new', link: `/learn/${slug}/assignments/${a.id}`, email: true,
      build: (t, locale) => ({ title: t('notify.assignment_new', { title: locale === 'am' && a.title_am ? a.title_am : a.title_en }), body: t('notify.assignment_new_body') }),
    });
  }
  res.flash('success', `builder.assignment_${status}`);
  back(res, `/assignments/${a.id}`);
});
router.post('/assignments/:assignmentId/delete', async (req, res) => {
  const a = await assignmentGuard(req);
  try {
    await assignments.remove(a.id);
    await audit(null, req, 'assignment.delete', 'assignment', a.id, { title: a.title_en });
    res.flash('success', 'builder.deleted');
    back(res, `/courses/${a.course_id}#assignments`);
  } catch (err) { if (!(err instanceof AppError)) throw err; res.flash('error', err.key); back(res, `/assignments/${a.id}`); }
});

// ---------------------------------------------------------------- exercises
function exerciseForm(body) {
  const f = new Form(body);
  f.text('title_en', { required: true, max: 160 }); f.text('title_am', { max: 160 });
  f.text('instructions_en', { max: 8000, multiline: true }); f.text('instructions_am', { max: 8000, multiline: true });
  f.oneOf('mode', ['practice', 'assessment']);
  f.oneOf('difficulty', ['easy', 'medium', 'hard'], { required: false });
  f.int('max_attempts', { min: 1, max: 100 });
  f.oneOf('reveal_answers', ['after_each_attempt', 'after_final_attempt', 'never']);
  if (f.values.reveal_answers === 'after_final_attempt' && !f.values.max_attempts) f.fail('max_attempts', 'exercises.attempts_for_reveal');
  const lesson = clean(body.lesson_id);
  f.values.lesson_id = isUuid(lesson) ? lesson : null;
  return f;
}
function questionValues(q) {
  const v = { type: q.type, prompt_en: q.prompt_en, prompt_am: q.prompt_am, explanation_en: q.explanation_en, explanation_am: q.explanation_am, points: Number(q.points) };
  if (q.type === 'single_choice' || q.type === 'multiple_choice') v.choices = q.options.map(o => `${q.answer.correct.includes(o.id) ? '* ' : ''}${o.text}`).join('\n');
  if (q.type === 'true_false') v.correct_tf = String(q.answer.correct);
  if (q.type === 'short_answer') v.accepted = (q.answer.accepted || []).join('\n');
  if (q.type === 'matching') v.pairs = q.options.left.map(l => `${l.text} = ${(q.options.right.find(r => r.id === q.answer.pairs[l.id]) || {}).text}`).join('\n');
  if (q.type === 'ordering') v.order_items = q.answer.order.map(id => (q.options.find(o => o.id === id) || {}).text).join('\n');
  if (q.type === 'code') { v.starter_code = q.options.starter_code; v.hints = (q.options.hints || []).join('\n'); v.tests = q.options.tests; }
  return v;
}
async function exercisePage(req, res, x, course, form, status = 200, qForm = null) {
  const modules = await curriculum.outline(course.id);
  const values = form ? form.values : x ? x : { lesson_id: isUuid(req.query.lesson) ? req.query.lesson : null, mode: 'practice', reveal_answers: 'after_each_attempt' };
  // Existing questions, turned back into the authoring form's fields.
  const questionForms = x ? x.questions.map(q => ({ q, values: questionValues(q) })) : [];
  view(res, 'exercise-form', { title: x ? x.title_en : res.locals.t('exercises.new'), x, course, modules, form: form || { values, errors: {} }, qForm, questionForms,
    types: exercises.QUESTION_TYPES, runnerConfigured: coderunner.configured(), nav: 'teach-courses' }, status);
}
router.get('/courses/:courseId/exercises/new', async (req, res) => {
  await access.requireCourseManager(req.user, req.params.courseId);
  await exercisePage(req, res, null, await courseOr404(req.params.courseId));
});
router.post('/courses/:courseId/exercises', async (req, res) => {
  await access.requireCourseManager(req.user, req.params.courseId);
  const course = await courseOr404(req.params.courseId);
  const f = exerciseForm(req.body);
  if (!f.ok) return exercisePage(req, res, null, course, f, 422);
  const id = await exercises.save(null, course.id, f.values, req.user.id);
  await audit(null, req, 'exercise.create', 'exercise', id);
  res.flash('success', 'exercises.created');
  back(res, `/exercises/${id}`);
});
async function exerciseGuard(req) {
  const x = await exercises.get(req.params.exerciseId);
  await access.requireCourseManager(req.user, x.course_id);
  return x;
}
router.get('/exercises/:exerciseId', async (req, res) => { const x = await exerciseGuard(req); await exercisePage(req, res, x, await courseOr404(x.course_id)); });
router.post('/exercises/:exerciseId', async (req, res) => {
  const x = await exerciseGuard(req);
  const f = exerciseForm(req.body);
  if (!f.ok) return exercisePage(req, res, x, await courseOr404(x.course_id), f, 422);
  await exercises.save(x.id, x.course_id, f.values, req.user.id);
  await audit(null, req, 'exercise.update', 'exercise', x.id);
  res.flash('success', 'builder.saved');
  back(res, `/exercises/${x.id}`);
});
router.post('/exercises/:exerciseId/status', async (req, res) => {
  const x = await exerciseGuard(req);
  await attempt(res, `/exercises/${x.id}`, async () => {
    const status = STATUS.includes(req.body.status) ? req.body.status : 'draft';
    await exercises.setStatus(x.id, status);
    await audit(null, req, `exercise.${status}`, 'exercise', x.id);
    res.flash('success', `builder.exercise_${status}`);
  });
});
router.post('/exercises/:exerciseId/delete', async (req, res) => {
  const x = await exerciseGuard(req);
  try {
    await exercises.remove(x.id);
    await audit(null, req, 'exercise.delete', 'exercise', x.id, { title: x.title_en });
    res.flash('success', 'builder.deleted');
    back(res, `/courses/${x.course_id}#exercises`);
  } catch (err) { if (!(err instanceof AppError)) throw err; res.flash('error', err.key); back(res, `/exercises/${x.id}`); }
});

async function saveQuestion(req, res, x, questionId) {
  const f = new Form(req.body);
  f.oneOf('type', exercises.QUESTION_TYPES);
  f.text('prompt_en', { required: true, max: 8000, multiline: true }); f.text('prompt_am', { max: 8000, multiline: true });
  f.text('explanation_en', { max: 4000, multiline: true }); f.text('explanation_am', { max: 4000, multiline: true });
  f.money('points', { required: true, max: 1000 });
  if (f.values.points != null && Number(f.values.points) <= 0) f.fail('points', 'validation.range');
  const parsed = f.values.type ? exercises.parseQuestionInput(f.values.type, req.body) : { error: 'validation.required' };
  if (parsed.error) f.fail('question', parsed.error);
  if (!f.ok) {
    const qForm = { id: questionId, values: { ...req.body }, errors: f.errors };
    return exercisePage(req, res, x, await courseOr404(x.course_id), null, 422, qForm);
  }
  await exercises.saveQuestion(x.id, questionId, { ...f.values, options: parsed.options, answer: parsed.answer });
  await audit(null, req, questionId ? 'question.update' : 'question.create', 'exercise', x.id);
  res.flash('success', 'builder.saved');
  back(res, `/exercises/${x.id}#questions`);
}
router.post('/exercises/:exerciseId/questions', async (req, res) => saveQuestion(req, res, await exerciseGuard(req), null));
router.post('/exercises/:exerciseId/questions/:questionId', async (req, res) => saveQuestion(req, res, await exerciseGuard(req), req.params.questionId));
router.post('/exercises/:exerciseId/questions/:questionId/delete', async (req, res) => {
  const x = await exerciseGuard(req);
  const used = (await db.one(`select count(*)::int as n from academy.exercise_attempts where exercise_id = $1`, [x.id])).n;
  if (used) { res.flash('error', 'exercises.has_attempts'); return back(res, `/exercises/${x.id}#questions`); }
  await exercises.deleteQuestion(x.id, req.params.questionId);
  res.flash('success', 'builder.deleted');
  back(res, `/exercises/${x.id}#questions`);
});

module.exports = router;
