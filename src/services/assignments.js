'use strict';
// Assignments, submissions and grading.
//
// Submission statuses: (no row) = not submitted -> submitted -> under_review -> graded
//                                                            \-> revision_requested -> submitted (new version) ...
// Rules:
//   * Every (re)submission is stored as a new version; earlier versions and their files are never deleted.
//   * Students can resubmit while the work is 'submitted' (if resubmission is allowed) or after a revision request.
//     Once a submission is under review or graded, only a revision request reopens it.
//   * Late work: if the cohort's due date has passed, the submission is refused when late work is not allowed,
//     otherwise accepted and flagged as late. Nothing is silently discarded.
//   * Grades and feedback are visible to the student once the status is 'graded' or 'revision_requested'.
const db = require('../db');
const storage = require('./storage');
const filetypes = require('../lib/filetypes');
const { AppError, badRequest, conflict, notFound } = require('../lib/errors');

const TYPES = ['text', 'file', 'code', 'project', 'mixed'];
const needs = type => ({
  text: type === 'text' || type === 'mixed' || type === 'project',
  files: type === 'file' || type === 'mixed' || type === 'project',
  code: type === 'code' || type === 'mixed',
  link: type === 'project' || type === 'mixed',
});

async function get(id) {
  const a = await db.one(`select * from academy.assignments where id = $1`, [id]);
  if (!a) throw notFound();
  return a;
}

const listForCourse = (courseId, { publishedOnly = false } = {}) => db.many(
  `select a.*, l.title_en as lesson_title_en,
          (select count(*) from academy.submissions s where s.assignment_id = a.id)::int as submissions,
          (select count(*) from academy.submissions s where s.assignment_id = a.id and s.status in ('submitted', 'under_review'))::int as to_review
     from academy.assignments a left join academy.lessons l on l.id = a.lesson_id
    where a.course_id = $1 ${publishedOnly ? `and a.status = 'published'` : ''} order by a.created_at`, [courseId]);

async function save(id, courseId, v, userId) {
  if (v.lesson_id) {
    const l = await db.one(`select course_id from academy.lessons where id = $1`, [v.lesson_id]);
    if (!l || l.course_id !== courseId) throw badRequest('validation.invalid');
  }
  const args = [v.lesson_id, v.title_en, v.title_am, v.description_en, v.description_am, v.instructions_en, v.instructions_am, v.submission_type,
    v.max_score, v.allowed_extensions, v.max_files, v.max_file_mb, v.starter_code, v.allow_resubmission, v.allow_late];
  if (id) {
    await db.query(
      `update academy.assignments set lesson_id = $2, title_en = $3, title_am = $4, description_en = $5, description_am = $6, instructions_en = $7,
              instructions_am = $8, submission_type = $9, max_score = $10, allowed_extensions = $11, max_files = $12, max_file_mb = $13,
              starter_code = $14, allow_resubmission = $15, allow_late = $16 where id = $1`, [id, ...args]);
    return id;
  }
  return (await db.one(
    `insert into academy.assignments (lesson_id, title_en, title_am, description_en, description_am, instructions_en, instructions_am, submission_type,
                                      max_score, allowed_extensions, max_files, max_file_mb, starter_code, allow_resubmission, allow_late, course_id, created_by)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17) returning id`, [...args, courseId, userId])).id;
}

const setStatus = (id, status) => db.query(
  `update academy.assignments set status = $2, published_at = case when $2 = 'published' then coalesce(published_at, now()) else published_at end where id = $1`, [id, status]);

async function remove(id) {
  const n = (await db.one(`select count(*)::int as n from academy.submissions where assignment_id = $1`, [id])).n;
  if (n) throw conflict('assignments.has_submissions');
  await db.query(`delete from academy.assignments where id = $1`, [id]);
}

// Due dates per cohort.
const deadlines = id => db.many(
  `select co.id as cohort_id, co.name, co.status, d.due_at from academy.cohorts co
     join academy.assignments a on a.course_id = co.course_id and a.id = $1
     left join academy.assignment_deadlines d on d.assignment_id = a.id and d.cohort_id = co.id
    where co.status <> 'cancelled' order by co.starts_on nulls last, co.created_at`, [id]);
async function setDeadline(assignmentId, cohortId, dueAt) {
  if (!dueAt) return db.query(`delete from academy.assignment_deadlines where assignment_id = $1 and cohort_id = $2`, [assignmentId, cohortId]);
  return db.query(
    `insert into academy.assignment_deadlines (assignment_id, cohort_id, due_at) values ($1, $2, $3)
     on conflict (assignment_id, cohort_id) do update set due_at = excluded.due_at`, [assignmentId, cohortId, dueAt]);
}
const dueAtFor = async (assignmentId, cohortId) =>
  (await db.one(`select due_at from academy.assignment_deadlines where assignment_id = $1 and cohort_id = $2`, [assignmentId, cohortId]))?.due_at || null;

// ---------------------------------------------------------------- student side
// The student's assignments for one course, with due date (their cohort) and their submission state.
const forStudent = (enrollment, { courseId = enrollment.course_id } = {}) => db.many(
  `select a.id, a.title_en, a.title_am, a.submission_type, a.max_score, a.lesson_id, d.due_at,
          s.id as submission_id, s.status as submission_status, s.submitted_at, s.is_late, s.version,
          case when s.status in ('graded', 'revision_requested') then g.score end as score
     from academy.assignments a
     left join academy.assignment_deadlines d on d.assignment_id = a.id and d.cohort_id = $2
     left join academy.submissions s on s.assignment_id = a.id and s.enrollment_id = $3
     left join academy.grades g on g.submission_id = s.id
    where a.course_id = $1 and a.status = 'published'
    order by d.due_at nulls last, a.created_at`, [courseId, enrollment.cohort_id, enrollment.id]);

async function studentView(assignmentId, enrollment) {
  const a = await db.one(`select * from academy.assignments where id = $1 and course_id = $2 and status = 'published'`, [assignmentId, enrollment.course_id]);
  if (!a) throw notFound();
  a.due_at = await dueAtFor(a.id, enrollment.cohort_id);
  a.submission = await db.one(`select * from academy.submissions where assignment_id = $1 and enrollment_id = $2`, [a.id, enrollment.id]);
  if (a.submission) {
    a.submission.files = await db.many(`select id, version, original_name, size_bytes from academy.submission_files where submission_id = $1 order by version desc, created_at`, [a.submission.id]);
    a.submission.versions = await db.many(`select version, submitted_at, is_late from academy.submission_versions where submission_id = $1 order by version desc`, [a.submission.id]);
    a.submission.grade = ['graded', 'revision_requested'].includes(a.submission.status)
      ? await db.one(`select score, feedback, graded_at, version from academy.grades where submission_id = $1`, [a.submission.id]) : null;
  }
  a.canSubmit = canSubmit(a, a.submission);
  return a;
}

// Returns null when the student may submit now, or the reason (an i18n key) why not.
function canSubmit(a, sub, now = new Date()) {
  const late = a.due_at && new Date(a.due_at) < now;
  if (late && !a.allow_late && !(sub && sub.status === 'revision_requested')) return 'assignments.closed_deadline';
  if (!sub) return null;
  if (sub.status === 'revision_requested') return null;
  if (sub.status === 'submitted' && a.allow_resubmission) return null;
  return sub.status === 'submitted' ? 'assignments.no_resubmission' : 'assignments.locked_review';
}

// files: [{ filename, buffer, size }]  (already size-limited by the upload parser)
async function submit(user, enrollment, assignmentId, v, files) {
  const a = await studentView(assignmentId, enrollment);
  if (a.canSubmit) throw new AppError(409, a.canSubmit);
  const need = needs(a.submission_type);
  const allowed = a.allowed_extensions.length ? a.allowed_extensions.filter(e => filetypes.RESOURCE_TYPES.includes(e)) : filetypes.RESOURCE_TYPES;
  // Validate everything before storing anything.
  if (files.length && !need.files) throw badRequest('assignments.files_not_allowed');
  if (files.length > a.max_files) throw badRequest('assignments.too_many_files', { n: a.max_files });
  const checked = files.map(f => {
    if (f.size > a.max_file_mb * 1024 * 1024) throw badRequest('uploads.too_big', { mb: a.max_file_mb });
    const type = filetypes.identify(f.filename, f.buffer, allowed);
    if (!type) throw badRequest('uploads.bad_type', { name: filetypes.safeName(f.filename), types: allowed.join(', ') });
    return { ...f, type, name: filetypes.safeName(f.filename) };
  });
  const text = need.text ? v.text_body : null, code = need.code ? v.code_body : null, link = need.link ? v.link_url : null;
  if (!text && !code && !link && !checked.length) throw badRequest('assignments.empty');
  if (checked.length && !storage.enabled()) throw new AppError(503, 'uploads.disabled');

  const stored = [];
  for (const f of checked) stored.push({ ...f, ...(await storage.put(`submissions/${a.id}`, f.name, f.buffer, f.type.mime)) });

  const isLate = Boolean(a.due_at && new Date(a.due_at) < new Date());
  return db.tx(async q => {
    let sub = await q.one(`select * from academy.submissions where assignment_id = $1 and enrollment_id = $2 for update`, [a.id, enrollment.id]);
    if (sub && canSubmit(a, sub)) throw new AppError(409, canSubmit(a, sub)); // re-checked under the lock (double submit, grading in between)
    if (!sub) {
      sub = await q.one(
        `insert into academy.submissions (assignment_id, enrollment_id, course_id, user_id, text_body, code_body, link_url, is_late)
         values ($1, $2, $3, $4, $5, $6, $7, $8) returning *`, [a.id, enrollment.id, a.course_id, user.id, text, code, link, isLate]);
    } else {
      sub = await q.one(
        `update academy.submissions set version = version + 1, status = 'submitted', text_body = $2, code_body = $3, link_url = $4, is_late = $5, submitted_at = now()
          where id = $1 returning *`, [sub.id, text, code, link, isLate]);
    }
    await q.query(`insert into academy.submission_versions (submission_id, version, text_body, code_body, link_url, is_late) values ($1, $2, $3, $4, $5, $6)`,
      [sub.id, sub.version, text, code, link, isLate]);
    for (const f of stored) {
      await q.query(`insert into academy.submission_files (submission_id, version, storage_path, original_name, mime_type, size_bytes) values ($1, $2, $3, $4, $5, $6)`,
        [sub.id, sub.version, f.key, f.name, f.type.mime, f.size]);
    }
    return { submission: sub, assignment: a };
  });
}

// ---------------------------------------------------------------- staff side
const submissionsFor = (assignmentId, cohortIds) => db.many(
  `select e.id as enrollment_id, e.cohort_id, u.id as user_id, u.full_name, u.email, co.name as cohort_name, d.due_at,
          s.id as submission_id, s.status, s.version, s.submitted_at, s.is_late, g.score
     from academy.enrollments e
     join academy.users u on u.id = e.user_id
     join academy.cohorts co on co.id = e.cohort_id
     join academy.assignments a on a.id = $1 and a.course_id = e.course_id
     left join academy.assignment_deadlines d on d.assignment_id = a.id and d.cohort_id = e.cohort_id
     left join academy.submissions s on s.assignment_id = a.id and s.enrollment_id = e.id
     left join academy.grades g on g.submission_id = s.id
    where e.status in ('active', 'completed') and e.cohort_id = any($2::uuid[])
    order by case s.status when 'submitted' then 0 when 'under_review' then 1 when 'revision_requested' then 2 when 'graded' then 3 else 4 end, u.full_name`,
  [assignmentId, cohortIds]);

async function submissionForStaff(id) {
  const s = await db.one(
    `select s.*, u.full_name, u.email, e.cohort_id, co.name as cohort_name, a.title_en as assignment_title, a.max_score, a.submission_type, a.course_id as a_course,
            d.due_at
       from academy.submissions s
       join academy.users u on u.id = s.user_id
       join academy.enrollments e on e.id = s.enrollment_id
       join academy.cohorts co on co.id = e.cohort_id
       join academy.assignments a on a.id = s.assignment_id
       left join academy.assignment_deadlines d on d.assignment_id = a.id and d.cohort_id = e.cohort_id
      where s.id = $1`, [id]);
  if (!s) throw notFound();
  s.versions = await db.many(`select * from academy.submission_versions where submission_id = $1 order by version desc`, [id]);
  s.files = await db.many(`select id, version, original_name, size_bytes, mime_type from academy.submission_files where submission_id = $1 order by version desc, created_at`, [id]);
  s.grade = await db.one(`select * from academy.grades where submission_id = $1`, [id]);
  s.history = await db.many(`select h.*, u.full_name as actor_name from academy.grade_history h left join academy.users u on u.id = h.actor_id where submission_id = $1 order by h.id desc`, [id]);
  return s;
}

// action: 'grade' | 'request_revision' | 'mark_under_review'
async function review(actor, submissionId, action, { score, feedback }) {
  return db.tx(async q => {
    const s = await q.one(`select s.*, a.max_score from academy.submissions s join academy.assignments a on a.id = s.assignment_id where s.id = $1 for update of s`, [submissionId]);
    if (!s) throw notFound();
    if (action === 'mark_under_review') {
      if (s.status !== 'submitted') throw conflict('assignments.wrong_status');
      await q.query(`update academy.submissions set status = 'under_review' where id = $1`, [s.id]);
      await q.query(`insert into academy.grade_history (submission_id, version, action, actor_id) values ($1, $2, 'under_review', $3)`, [s.id, s.version, actor.id]);
      return { ...s, status: 'under_review' };
    }
    if (action === 'grade') {
      if (score == null) throw badRequest('assignments.score_required');
      if (Number(score) > Number(s.max_score)) throw badRequest('assignments.score_too_high', { max: Number(s.max_score) });
    }
    if (action === 'request_revision' && !feedback) throw badRequest('assignments.feedback_required');
    const had = await q.one(`select 1 as x from academy.grades where submission_id = $1`, [s.id]);
    await q.query(
      `insert into academy.grades (submission_id, version, score, feedback, graded_by, graded_at) values ($1, $2, $3, $4, $5, now())
       on conflict (submission_id) do update set version = excluded.version, score = excluded.score, feedback = excluded.feedback, graded_by = excluded.graded_by, graded_at = now()`,
      [s.id, s.version, action === 'grade' ? score : null, feedback, actor.id]);
    const status = action === 'grade' ? 'graded' : 'revision_requested';
    await q.query(`update academy.submissions set status = $2 where id = $1`, [s.id, status]);
    await q.query(`insert into academy.grade_history (submission_id, version, action, score, feedback, actor_id) values ($1, $2, $3, $4, $5, $6)`,
      [s.id, s.version, action === 'grade' ? (had && s.status === 'graded' ? 'regraded' : 'graded') : 'revision_requested', action === 'grade' ? score : null, feedback, actor.id]);
    return { ...s, status };
  });
}

const fileForDownload = async id => {
  const f = await db.one(
    `select f.*, s.user_id, s.course_id, e.cohort_id from academy.submission_files f join academy.submissions s on s.id = f.submission_id
       join academy.enrollments e on e.id = s.enrollment_id where f.id = $1`, [id]);
  if (!f) throw notFound();
  return f;
};

// Work waiting for review in the given cohorts (instructor overview).
const pendingReview = (cohortIds, limit = 20) => db.many(
  `select s.id, s.status, s.submitted_at, s.is_late, u.full_name, a.title_en as assignment_title, a.id as assignment_id, co.name as cohort_name
     from academy.submissions s join academy.enrollments e on e.id = s.enrollment_id join academy.users u on u.id = s.user_id
     join academy.assignments a on a.id = s.assignment_id join academy.cohorts co on co.id = e.cohort_id
    where s.status in ('submitted', 'under_review') and e.cohort_id = any($1::uuid[]) order by s.submitted_at limit $2`, [cohortIds, limit]);

module.exports = {
  TYPES, needs, get, listForCourse, save, setStatus, remove, deadlines, setDeadline, dueAtFor, forStudent, studentView, canSubmit, submit,
  submissionsFor, submissionForStaff, review, fileForDownload, pendingReview,
};
