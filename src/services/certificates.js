'use strict';
// Certificates of completion.
//   * Eligibility is computed from real records against the course's rules (certificate_rules, defaults otherwise):
//     lessons completed, assignments submitted, exercises attempted, attendance, and optionally an average score.
//   * A certificate is issued only to an eligible student with an active/completed enrollment, at most one valid
//     certificate per enrollment (database index). Name, course title, dates and signatory are frozen at issue time.
//   * Public identifiers are random: the certificate ID (60 bits, shown on the document) and the verification code
//     (128 bits, in the QR code). The public lookup is rate-limited and shows only what is needed to verify.
//   * A revoked certificate is reported as revoked everywhere (verification page, PDF watermark).
const crypto = require('crypto');
const db = require('../db');
const config = require('../config');
const settings = require('./settings');
const curriculum = require('./curriculum');
const notifications = require('./notifications');
const { badRequest, conflict, notFound } = require('../lib/errors');

const DEFAULT_RULES = { min_lessons_pct: 80, min_assignments_pct: 80, min_exercises_pct: 0, min_attendance_pct: 75, min_score_pct: null, requires_approval: true, signatory_name: null, signatory_title: null };
const ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ'; // no 0/O/1/I
function serial() {
  const bytes = crypto.randomBytes(12);
  const chars = [...bytes].map(b => ALPHABET[b % 32]).join('');
  return `EL-${chars.slice(0, 4)}-${chars.slice(4, 8)}-${chars.slice(8, 12)}`;
}
const code = () => crypto.randomBytes(16).toString('base64url');
const verifyUrl = c => `${config.appUrl}/en/verify/${c.verification_code}`;

async function rules(courseId) {
  const r = await db.one(`select * from academy.certificate_rules where course_id = $1`, [courseId]);
  return { ...DEFAULT_RULES, ...(r || {}), course_id: courseId, custom: Boolean(r) };
}
async function saveRules(actor, courseId, v) {
  await db.query(
    `insert into academy.certificate_rules (course_id, min_lessons_pct, min_assignments_pct, min_exercises_pct, min_attendance_pct, min_score_pct,
                                            requires_approval, signatory_name, signatory_title, updated_by, updated_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, now())
     on conflict (course_id) do update set min_lessons_pct = excluded.min_lessons_pct, min_assignments_pct = excluded.min_assignments_pct,
       min_exercises_pct = excluded.min_exercises_pct, min_attendance_pct = excluded.min_attendance_pct, min_score_pct = excluded.min_score_pct,
       requires_approval = excluded.requires_approval, signatory_name = excluded.signatory_name, signatory_title = excluded.signatory_title,
       updated_by = excluded.updated_by, updated_at = now()`,
    [courseId, v.min_lessons_pct, v.min_assignments_pct, v.min_exercises_pct, v.min_attendance_pct, v.min_score_pct, v.requires_approval,
      v.signatory_name || null, v.signatory_title || null, actor.id]);
}

const pct = (n, d) => (d > 0 ? Math.floor((n * 100) / d) : 100);

// Measures one enrollment against the course rules.
async function evaluate(e, r = null, prog = null) {
  r = r || await rules(e.course_id);
  prog = prog || await curriculum.progress(e.id, e.course_id);
  const work = await db.one(
    `select (select count(*) from academy.assignments a where a.course_id = $2 and a.status = 'published')::int as assignments,
            (select count(*) from academy.assignments a join academy.submissions s on s.assignment_id = a.id and s.enrollment_id = $1
              where a.course_id = $2 and a.status = 'published')::int as submitted,
            (select count(*) from academy.exercises x where x.course_id = $2 and x.status = 'published')::int as exercises,
            (select count(distinct x.id) from academy.exercises x join academy.exercise_attempts t on t.exercise_id = x.id and t.enrollment_id = $1
              where x.course_id = $2 and x.status = 'published')::int as attempted,
            (select count(*) from academy.class_sessions s where s.cohort_id = $3 and s.status <> 'cancelled' and s.ends_at <= now()
                and not exists (select 1 from academy.attendance a where a.session_id = s.id and a.enrollment_id = $1 and a.status = 'excused'))::int as sessions,
            (select count(*) from academy.attendance a join academy.class_sessions s on s.id = a.session_id
              where a.enrollment_id = $1 and a.status in ('present', 'late') and s.status <> 'cancelled' and s.ends_at <= now())::int as attended`,
    [e.id, e.course_id, e.cohort_id]);
  const criteria = [
    { name: 'lessons', value: prog.total ? prog.percent : 100, required: r.min_lessons_pct, detail: `${prog.completed}/${prog.total}` },
    { name: 'assignments', value: pct(work.submitted, work.assignments), required: r.min_assignments_pct, detail: `${work.submitted}/${work.assignments}` },
    { name: 'exercises', value: pct(work.attempted, work.exercises), required: r.min_exercises_pct, detail: `${work.attempted}/${work.exercises}` },
    { name: 'attendance', value: pct(work.attended, work.sessions), required: r.min_attendance_pct, detail: `${work.attended}/${work.sessions}` },
  ];
  if (r.min_score_pct != null) {
    const s = await db.one(
      `select coalesce(sum(g.score), 0) as got, coalesce(sum(a.max_score), 0) as max
         from academy.submissions s join academy.grades g on g.submission_id = s.id join academy.assignments a on a.id = s.assignment_id
        where s.enrollment_id = $1 and s.status = 'graded'`, [e.id]);
    const x = await db.one(
      `select coalesce(sum(best.score), 0) as got, coalesce(sum(best.max_score), 0) as max from (
         select distinct on (t.exercise_id) t.score, t.max_score from academy.exercise_attempts t
          where t.enrollment_id = $1 and t.status in ('graded', 'reviewed') order by t.exercise_id, t.score desc) best`, [e.id]);
    const got = Number(s.got) + Number(x.got), max = Number(s.max) + Number(x.max);
    criteria.push({ name: 'score', value: max > 0 ? Math.floor((got * 100) / max) : 0, required: r.min_score_pct, detail: max > 0 ? `${got}/${max}` : '—' });
  }
  for (const c of criteria) c.ok = c.value >= c.required;
  return { criteria, eligible: criteria.every(c => c.ok), rules: r };
}

const VALID = `c.revoked_at is null`;
const certFor = enrollmentId => db.one(`select * from academy.certificates c where c.enrollment_id = $1 and ${VALID}`, [enrollmentId]);

async function issue(actor, enrollmentId, { asStudent = false } = {}) {
  const e0 = await db.one(`select * from academy.enrollments where id = $1`, [enrollmentId]);
  if (!e0) throw notFound();
  if (asStudent && e0.user_id !== actor.id) throw notFound();
  const ev = await evaluate(e0);
  if (asStudent && ev.rules.requires_approval) throw badRequest('certificates.needs_approval');
  if (!ev.eligible) throw conflict('certificates.not_eligible');
  const defaults = await settings.all();
  const cert = await db.tx(async q => {
    const e = await q.one(
      `select e.*, u.full_name, en.title as course_title from academy.enrollments e join academy.users u on u.id = e.user_id
         join academy.course_translations en on en.course_id = e.course_id and en.locale = 'en' where e.id = $1 for update of e`, [enrollmentId]);
    if (!['active', 'completed'].includes(e.status)) throw conflict('certificates.not_enrolled');
    if (await q.one(`select 1 as x from academy.certificates c where c.enrollment_id = $1 and ${VALID}`, [e.id])) throw conflict('certificates.already_issued');
    const c = await q.one(
      `insert into academy.certificates (enrollment_id, user_id, course_id, cohort_id, serial, verification_code, issued_by, student_name, course_title,
                                         completed_on, signatory_name, signatory_title, evidence)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, (now() at time zone 'Africa/Addis_Ababa')::date, $10, $11, $12) returning *`,
      [e.id, e.user_id, e.course_id, e.cohort_id, serial(), code(), actor.id, e.full_name, e.course_title,
        ev.rules.signatory_name || defaults['certificates.signatory_name'] || null, ev.rules.signatory_title || defaults['certificates.signatory_title'] || null,
        JSON.stringify({ criteria: ev.criteria.map(({ name, value, required }) => ({ name, value, required })) })]);
    await q.query(`insert into academy.certificate_events (certificate_id, action, actor_id) values ($1, 'issued', $2)`, [c.id, actor.id]);
    if (e.status === 'active') {
      await q.query(`update academy.enrollments set status = 'completed' where id = $1`, [e.id]);
      await q.query(`insert into academy.enrollment_events (enrollment_id, from_status, to_status, actor_id, message) values ($1, 'active', 'completed', $2, 'Certificate issued')`, [e.id, actor.id]);
    }
    return c;
  });
  await notifications.notify([cert.user_id], {
    kind: 'certificate.issued', link: `/certificates/${cert.id}`, email: true, category: 'certificate',
    build: t => ({ title: t('notify.certificate_issued', { course: cert.course_title }), body: t('notify.certificate_issued_body', { serial: cert.serial }) }),
  });
  return cert;
}

async function revoke(actor, certId, reason) {
  if (!reason || reason.length < 3) throw badRequest('certificates.reason_required');
  const c = await db.tx(async q => {
    const row = await q.one(`select * from academy.certificates where id = $1 for update`, [certId]);
    if (!row) throw notFound();
    if (row.revoked_at) throw conflict('certificates.already_revoked');
    await q.query(`update academy.certificates set revoked_at = now(), revocation_reason = $2, revoked_by = $3 where id = $1`, [row.id, reason, actor.id]);
    await q.query(`insert into academy.certificate_events (certificate_id, action, actor_id, note) values ($1, 'revoked', $2, $3)`, [row.id, actor.id, reason]);
    return row;
  });
  await notifications.notify([c.user_id], {
    kind: 'certificate.revoked', link: `/certificates/${c.id}`, category: 'certificate',
    build: t => ({ title: t('notify.certificate_revoked', { course: c.course_title }), body: reason }),
  });
  return c;
}

async function get(id, { userId = null } = {}) {
  const c = await db.one(`select c.*, co.name as cohort_name from academy.certificates c left join academy.cohorts co on co.id = c.cohort_id
    where c.id = $1 ${userId ? 'and c.user_id = $2' : ''}`, userId ? [id, userId] : [id]);
  if (!c) throw notFound();
  c.events = await db.many(`select ev.*, u.full_name as actor_name from academy.certificate_events ev left join academy.users u on u.id = ev.actor_id
    where ev.certificate_id = $1 order by ev.id`, [id]);
  return c;
}

// Public lookup by verification code or certificate ID. Returns only what a verifier needs.
async function lookup(input) {
  const s = String(input || '').trim();
  let c = null;
  if (/^[A-Za-z0-9_-]{20,64}$/.test(s)) c = await db.one(`select * from academy.certificates where verification_code = $1`, [s]);
  if (!c) {
    const id = s.toUpperCase().replace(/[^A-Z0-9]/g, '');
    const m = id.match(/^EL([2-9A-HJ-NP-Z]{12})$/);
    if (m) c = await db.one(`select * from academy.certificates where serial = $1`, [`EL-${m[1].slice(0, 4)}-${m[1].slice(4, 8)}-${m[1].slice(8)}`]);
  }
  if (!c) return null;
  return { valid: !c.revoked_at, serial: c.serial, student_name: c.student_name, course_title: c.course_title, completed_on: c.completed_on,
    issued_at: c.issued_at, revoked_at: c.revoked_at };
}

async function adminList({ q = '', courseId = '', state = '', page = 1, perPage = 30 } = {}) {
  const params = [], where = [];
  const add = (sql, v) => { params.push(v); where.push(sql.replace(/\?/g, `$${params.length}`)); };
  if (q) add('(c.student_name ilike ? or c.serial ilike ? or u.email ilike ?)', `%${q.replace(/[\\%_]/g, m => `\\${m}`)}%`);
  if (courseId) add('c.course_id = ?', courseId);
  if (state === 'valid') where.push('c.revoked_at is null');
  if (state === 'revoked') where.push('c.revoked_at is not null');
  params.push(perPage + 1, (page - 1) * perPage);
  return db.many(`select c.*, u.email, co.name as cohort_name from academy.certificates c join academy.users u on u.id = c.user_id
      left join academy.cohorts co on co.id = c.cohort_id ${where.length ? `where ${where.join(' and ')}` : ''}
      order by c.issued_at desc limit $${params.length - 1} offset $${params.length}`, params);
}

// Everyone in a cohort with their eligibility and certificate.
async function cohortReport(cohortId) {
  const rows = await db.many(
    `select e.*, u.full_name, u.email from academy.enrollments e join academy.users u on u.id = e.user_id
      where e.cohort_id = $1 and e.status in ('active', 'completed') order by u.full_name`, [cohortId]);
  if (!rows.length) return [];
  const r = await rules(rows[0].course_id);
  const progressBy = await curriculum.progressMany(rows.map(e => e.id), rows[0].course_id);
  for (const e of rows) {
    e.evaluation = await evaluate(e, r, progressBy.get(e.id));
    e.certificate = await certFor(e.id);
  }
  return rows;
}

async function forUser(userId) {
  const enrollments = await db.many(
    `select e.*, en.title as course_title_en, coalesce(nullif(am.title, ''), en.title) as course_title_am, co.name as cohort_name
       from academy.enrollments e join academy.cohorts co on co.id = e.cohort_id
       join academy.course_translations en on en.course_id = e.course_id and en.locale = 'en'
       left join academy.course_translations am on am.course_id = e.course_id and am.locale = 'am'
      where e.user_id = $1 and e.status in ('active', 'completed') order by e.created_at desc`, [userId]);
  for (const e of enrollments) {
    e.certificate = await db.one(`select * from academy.certificates where enrollment_id = $1 order by issued_at desc limit 1`, [e.id]);
    if (!e.certificate || e.certificate.revoked_at) e.evaluation = await evaluate(e);
  }
  return enrollments;
}

module.exports = { DEFAULT_RULES, rules, saveRules, evaluate, issue, revoke, get, lookup, adminList, cohortReport, forUser, verifyUrl, certFor };
