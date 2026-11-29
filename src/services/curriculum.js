'use strict';
// Course structure (Course > Module > Lesson > Resources) for the content builder, and the student's view of it.
//
// Progress rule (the same everywhere): a course's required items are its PUBLISHED lessons inside PUBLISHED modules.
// A lesson counts only when the student marks it complete; lessons of kind 'exercise' or 'assignment' can only be
// marked complete once the linked work has been attempted / submitted. Opening a lesson never completes it.
const db = require('../db');
const { badRequest, conflict, notFound } = require('../lib/errors');

// ---------------------------------------------------------------------------------------------------------------
// Outline
// ---------------------------------------------------------------------------------------------------------------
async function outline(courseId, { publishedOnly = false } = {}) {
  const modules = await db.many(
    `select * from academy.course_modules where course_id = $1 ${publishedOnly ? `and status = 'published'` : ''} order by position, created_at`, [courseId]);
  const lessons = await db.many(
    `select l.id, l.module_id, l.position, l.kind, l.title_en, l.title_am, l.summary_en, l.summary_am, l.duration_minutes, l.status,
            (select count(*) from academy.lesson_progress p where p.lesson_id = l.id)::int as completions
       from academy.lessons l where l.course_id = $1 ${publishedOnly ? `and l.status = 'published'` : ''} order by l.position, l.created_at`, [courseId]);
  for (const m of modules) m.lessons = lessons.filter(l => l.module_id === m.id);
  return modules;
}

// Published lessons, in reading order, for one course.
const publishedSequence = courseId => db.many(
  `select l.id, l.title_en, l.title_am, l.kind, l.module_id from academy.lessons l
     join academy.course_modules m on m.id = l.module_id
    where l.course_id = $1 and l.status = 'published' and m.status = 'published'
    order by m.position, m.created_at, l.position, l.created_at`, [courseId]);

async function progress(enrollmentId, courseId) {
  const seq = await publishedSequence(courseId);
  const done = new Set((await db.many(`select lesson_id from academy.lesson_progress where enrollment_id = $1`, [enrollmentId])).map(r => r.lesson_id));
  return buildProgress(seq, done);
}

// Progress for many enrollments of one course with two queries in total (cohort pages, certificate reports).
async function progressMany(enrollmentIds, courseId) {
  const seq = await publishedSequence(courseId);
  const rows = enrollmentIds.length
    ? await db.many(`select enrollment_id, lesson_id from academy.lesson_progress where enrollment_id = any($1::uuid[])`, [enrollmentIds]) : [];
  const sets = new Map(enrollmentIds.map(id => [id, new Set()]));
  for (const r of rows) sets.get(r.enrollment_id)?.add(r.lesson_id);
  return new Map(enrollmentIds.map(id => [id, buildProgress(seq, sets.get(id))]));
}

function buildProgress(seq, done) {
  const completed = seq.filter(l => done.has(l.id)).length;
  const byModule = {};
  for (const l of seq) {
    byModule[l.module_id] ||= { total: 0, completed: 0 };
    byModule[l.module_id].total++;
    if (done.has(l.id)) byModule[l.module_id].completed++;
  }
  const next = seq.find(l => !done.has(l.id)) || null;
  return { total: seq.length, completed, percent: seq.length ? Math.round((completed / seq.length) * 100) : 0, done, byModule, next, sequence: seq };
}

// ---------------------------------------------------------------------------------------------------------------
// Ordering helpers: siblings are renumbered 1..n inside a transaction.
// ---------------------------------------------------------------------------------------------------------------
async function move(table, parentColumn, id, direction) {
  return db.tx(async q => {
    const row = await q.one(`select id, ${parentColumn} as parent from academy.${table} where id = $1 for update`, [id]);
    if (!row) throw notFound();
    const siblings = await q.many(`select id from academy.${table} where ${parentColumn} = $1 order by position, created_at for update`, [row.parent]);
    const i = siblings.findIndex(s => s.id === id);
    const j = direction === 'up' ? i - 1 : i + 1;
    if (j < 0 || j >= siblings.length) return row.parent;
    [siblings[i], siblings[j]] = [siblings[j], siblings[i]];
    for (const [k, s] of siblings.entries()) await q.query(`update academy.${table} set position = $2 where id = $1`, [s.id, k + 1]);
    return row.parent;
  });
}
const nextPosition = async (table, parentColumn, parentId) =>
  (await db.one(`select coalesce(max(position), 0) + 1 as p from academy.${table} where ${parentColumn} = $1`, [parentId])).p;

// ---------------------------------------------------------------------------------------------------------------
// Modules
// ---------------------------------------------------------------------------------------------------------------
const getModule = async id => { const m = await db.one(`select * from academy.course_modules where id = $1`, [id]); if (!m) throw notFound(); return m; };

async function createModule(courseId, v) {
  const position = await nextPosition('course_modules', 'course_id', courseId);
  return (await db.one(
    `insert into academy.course_modules (course_id, position, title_en, title_am, summary_en, summary_am, status) values ($1, $2, $3, $4, $5, $6, 'draft') returning id`,
    [courseId, position, v.title_en, v.title_am, v.summary_en, v.summary_am])).id;
}
const updateModule = (id, v) => db.query(
  `update academy.course_modules set title_en = $2, title_am = $3, summary_en = $4, summary_am = $5 where id = $1`,
  [id, v.title_en, v.title_am, v.summary_en, v.summary_am]);
const setModuleStatus = (id, status) => db.query(`update academy.course_modules set status = $2 where id = $1`, [id, status]);

async function deleteModule(id) {
  const n = (await db.one(`select count(*)::int as n from academy.lessons where module_id = $1`, [id])).n;
  if (n) throw conflict('builder.module_not_empty');
  await db.query(`delete from academy.course_modules where id = $1`, [id]);
}

// ---------------------------------------------------------------------------------------------------------------
// Lessons
// ---------------------------------------------------------------------------------------------------------------
async function getLesson(id) {
  const l = await db.one(`select l.*, m.status as module_status, m.title_en as module_title_en, m.title_am as module_title_am
                            from academy.lessons l join academy.course_modules m on m.id = l.module_id where l.id = $1`, [id]);
  if (!l) throw notFound();
  return l;
}

async function createLesson(moduleId, v, userId) {
  const m = await getModule(moduleId);
  const position = await nextPosition('lessons', 'module_id', moduleId);
  return (await db.one(
    `insert into academy.lessons (course_id, module_id, position, kind, title_en, title_am, created_by) values ($1, $2, $3, $4, $5, $6, $7) returning id`,
    [m.course_id, moduleId, position, v.kind, v.title_en, v.title_am, userId])).id;
}

async function updateLesson(id, v) {
  const lesson = await getLesson(id);
  if (v.module_id && v.module_id !== lesson.module_id) {
    const target = await getModule(v.module_id);
    if (target.course_id !== lesson.course_id) throw badRequest('validation.invalid');
  }
  await db.query(
    `update academy.lessons set module_id = $2, kind = $3, title_en = $4, title_am = $5, summary_en = $6, summary_am = $7, body_en = $8, body_am = $9,
            objectives_en = $10, objectives_am = $11, video_url = $12, embed_url = $13, duration_minutes = $14
      where id = $1`,
    [id, v.module_id || lesson.module_id, v.kind, v.title_en, v.title_am, v.summary_en, v.summary_am, v.body_en, v.body_am,
      JSON.stringify(v.objectives_en || []), JSON.stringify(v.objectives_am || []), v.video_url, v.embed_url, v.duration_minutes]);
}

const setLessonStatus = (id, status) => db.query(
  `update academy.lessons set status = $2, published_at = case when $2 = 'published' then coalesce(published_at, now()) else published_at end where id = $1`, [id, status]);

async function deleteLesson(id) {
  const n = (await db.one(`select count(*)::int as n from academy.lesson_progress where lesson_id = $1`, [id])).n;
  if (n) throw conflict('builder.lesson_has_progress', { n });
  await db.query(`delete from academy.lessons where id = $1`, [id]);
}

// ---------------------------------------------------------------------------------------------------------------
// Resources (files, links, videos, recordings) attached to a course, module, lesson, session or assignment
// ---------------------------------------------------------------------------------------------------------------
const TARGETS = { course: 'course_id', module: 'module_id', lesson: 'lesson_id', session: 'session_id', assignment: 'assignment_id' };

function resourcesFor(target, id, { publishedOnly = false } = {}) {
  const col = TARGETS[target];
  // Every resource records its course; "course" resources are the ones attached to nothing narrower.
  const only = target === 'course' ? 'and module_id is null and lesson_id is null and session_id is null and assignment_id is null' : '';
  return db.many(`select * from academy.materials where ${col} = $1 ${only} ${publishedOnly ? `and status = 'published'` : ''} order by position, created_at`, [id]);
}

async function addResource(scope, v, userId) {
  const only = scope.target === 'course' ? 'and module_id is null and lesson_id is null and session_id is null and assignment_id is null' : '';
  const position = (await db.one(`select coalesce(max(position), 0) + 1 as p from academy.materials where ${TARGETS[scope.target]} = $1 ${only}`, [scope.id])).p;
  return (await db.one(
    `insert into academy.materials (course_id, cohort_id, module_id, lesson_id, session_id, assignment_id, title, description, kind, url,
                                    storage_bucket, storage_path, mime_type, size_bytes, original_name, visibility, status, position, uploaded_by)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19) returning id`,
    [scope.course_id || scope.courseId || null, scope.cohort_id || null, scope.module_id || null, scope.lesson_id || null, scope.session_id || null, scope.assignment_id || null,
      v.title, v.description, v.kind, v.url || null, v.bucket || null, v.key || null, v.mime || null, v.size || null, v.original_name || null,
      v.visibility || 'enrolled', v.status || 'published', position, userId])).id;
}
const getResource = async id => { const r = await db.one(`select * from academy.materials where id = $1`, [id]); if (!r) throw notFound(); return r; };
const deleteResource = id => db.query(`delete from academy.materials where id = $1`, [id]);
const setResourceStatus = (id, status) => db.query(`update academy.materials set status = $2 where id = $1`, [id, status]);

// The course a resource belongs to (for permission checks), whatever it is attached to.
async function resourceCourseId(r) {
  if (r.course_id) return r.course_id;
  if (r.lesson_id) return (await db.one(`select course_id from academy.lessons where id = $1`, [r.lesson_id]))?.course_id;
  if (r.module_id) return (await db.one(`select course_id from academy.course_modules where id = $1`, [r.module_id]))?.course_id;
  if (r.assignment_id) return (await db.one(`select course_id from academy.assignments where id = $1`, [r.assignment_id]))?.course_id;
  if (r.session_id || r.cohort_id) return (await db.one(`select co.course_id from academy.cohorts co where co.id = coalesce($1, (select cohort_id from academy.class_sessions where id = $2))`, [r.cohort_id, r.session_id]))?.course_id;
  return null;
}

// ---------------------------------------------------------------------------------------------------------------
// Student side
// ---------------------------------------------------------------------------------------------------------------
async function lessonForStudent(courseId, lessonId) {
  const l = await db.one(
    `select l.*, m.title_en as module_title_en, m.title_am as module_title_am from academy.lessons l join academy.course_modules m on m.id = l.module_id
      where l.id = $1 and l.course_id = $2 and l.status = 'published' and m.status = 'published'`, [lessonId, courseId]);
  if (!l) throw notFound();
  return l;
}

// What the student still has to do before this lesson can be marked complete.
async function completionBlockers(enrollmentId, lesson) {
  if (lesson.kind === 'exercise') {
    const missing = await db.many(
      `select x.id from academy.exercises x where x.lesson_id = $1 and x.status = 'published'
          and not exists (select 1 from academy.exercise_attempts a where a.exercise_id = x.id and a.enrollment_id = $2)`, [lesson.id, enrollmentId]);
    return missing.length ? 'learn.complete_needs_exercise' : null;
  }
  if (lesson.kind === 'assignment') {
    const missing = await db.many(
      `select a.id from academy.assignments a where a.lesson_id = $1 and a.status = 'published'
          and not exists (select 1 from academy.submissions s where s.assignment_id = a.id and s.enrollment_id = $2)`, [lesson.id, enrollmentId]);
    return missing.length ? 'learn.complete_needs_assignment' : null;
  }
  return null;
}

async function completeLesson(enrollment, lesson) {
  const blocker = await completionBlockers(enrollment.id, lesson);
  if (blocker) throw conflict(blocker);
  // The primary key (enrollment_id, lesson_id) makes a second completion a no-op.
  await db.query(`insert into academy.lesson_progress (enrollment_id, lesson_id, course_id) values ($1, $2, $3) on conflict do nothing`,
    [enrollment.id, lesson.id, lesson.course_id]);
}
const uncompleteLesson = (enrollment, lesson) => db.query(`delete from academy.lesson_progress where enrollment_id = $1 and lesson_id = $2`, [enrollment.id, lesson.id]);

const recordView = (enrollmentId, lessonId) => db.query(
  `insert into academy.lesson_views (enrollment_id, lesson_id) values ($1, $2)
   on conflict (enrollment_id, lesson_id) do update set last_viewed_at = now(), view_count = academy.lesson_views.view_count + 1`, [enrollmentId, lessonId]);

const recentLessons = (userId, limit = 5) => db.many(
  `select v.last_viewed_at, l.id, l.title_en, l.title_am, l.kind, c.slug
     from academy.lesson_views v
     join academy.enrollments e on e.id = v.enrollment_id and e.user_id = $1 and e.status in ('active', 'completed')
     join academy.lessons l on l.id = v.lesson_id and l.status = 'published'
     join academy.courses c on c.id = l.course_id
    order by v.last_viewed_at desc limit $2`, [userId, limit]);

module.exports = {
  progressMany,
  outline, publishedSequence, progress, move, getModule, createModule, updateModule, setModuleStatus, deleteModule,
  getLesson, createLesson, updateLesson, setLessonStatus, deleteLesson, resourcesFor, addResource, getResource, deleteResource,
  setResourceStatus, resourceCourseId, lessonForStudent, completionBlockers, completeLesson, uncompleteLesson, recordView, recentLessons, TARGETS,
};
