'use strict';
// Live class sessions, attendance and announcements.
// Times are stored as timestamptz (an absolute instant) and shown in the cohort's time zone (Africa/Addis_Ababa).
// Sessions can be generated from a cohort's weekly schedule (start date to end date) and then edited one by one.
const db = require('../db');
const { badRequest, conflict, notFound } = require('../lib/errors');

// Status shown to people: a scheduled session whose time has come is "in progress", and one whose end has passed
// is "completed", unless an instructor recorded something else.
const EFFECTIVE = `case when s.status in ('scheduled', 'rescheduled') and now() >= s.ends_at then 'completed'
                        when s.status in ('scheduled', 'rescheduled') and now() >= s.starts_at then 'in_progress'
                        else s.status end`;
const SESSION_SELECT = `select s.*, ${EFFECTIVE} as effective_status, co.name as cohort_name, co.timezone, co.course_id, co.location as cohort_location
                          from academy.class_sessions s join academy.cohorts co on co.id = s.cohort_id`;

async function generateFromSchedule(cohortId, userId) {
  const co = await db.one(`select * from academy.cohorts where id = $1`, [cohortId]);
  if (!co) throw notFound();
  if (!co.starts_on || !co.ends_on) throw badRequest('classes.need_dates');
  const slots = await db.many(`select * from academy.cohort_schedule_slots where cohort_id = $1`, [cohortId]);
  if (!slots.length) throw badRequest('classes.need_slots');
  const rows = await db.many(
    `insert into academy.class_sessions (cohort_id, starts_at, ends_at, location, created_by)
     select $1, (d::date + sl.start_time) at time zone co.timezone, (d::date + sl.end_time) at time zone co.timezone, co.location, $2
       from academy.cohorts co
       cross join generate_series(co.starts_on, co.ends_on, interval '1 day') as d
       join academy.cohort_schedule_slots sl on sl.cohort_id = co.id and sl.weekday = extract(isodow from d)::int
      where co.id = $1
     on conflict (cohort_id, starts_at) where status <> 'cancelled' do nothing
     returning id`, [cohortId, userId]);
  return rows.length;
}

const forCohort = cohortId => db.many(`${SESSION_SELECT} where s.cohort_id = $1 order by s.starts_at`, [cohortId]);
const upcomingFor = (cohortIds, { limit = 10 } = {}) => db.many(
  `${SESSION_SELECT} where s.cohort_id = any($1::uuid[]) and s.ends_at >= now() and s.status <> 'cancelled' order by s.starts_at limit $2`, [cohortIds, limit]);
// "2027-02-01" + "17:30" in a time zone -> an absolute instant.
const toInstant = async (date, time, tz = 'Africa/Addis_Ababa') => (await db.one(`select (($1 || ' ' || $2)::timestamp at time zone $3) as t`, [date, time, tz])).t;
// An instant -> { date, time } in a time zone, for edit forms.
const toLocal = async (instant, tz = 'Africa/Addis_Ababa') => db.one(
  `select to_char($1::timestamptz at time zone $2, 'YYYY-MM-DD') as date, to_char($1::timestamptz at time zone $2, 'HH24:MI') as time`, [instant, tz]);
const inRange = (cohortIds, fromIso, toIso) => db.many(
  `${SESSION_SELECT} where s.cohort_id = any($1::uuid[]) and s.starts_at >= $2 and s.starts_at < $3 order by s.starts_at`, [cohortIds, fromIso, toIso]);

async function get(id) {
  const s = await db.one(`${SESSION_SELECT} where s.id = $1`, [id]);
  if (!s) throw notFound();
  return s;
}

async function create(cohortId, v, userId) {
  try {
    return (await db.one(
      `insert into academy.class_sessions (cohort_id, title, description, starts_at, ends_at, meeting_url, location, created_by)
       values ($1, $2, $3, $4, $5, $6, $7, $8) returning id`,
      [cohortId, v.title, v.description, v.starts_at, v.ends_at, v.meeting_url, v.location, userId])).id;
  } catch (err) { if (err.code === '23505') throw conflict('classes.duplicate_time'); throw err; }
}

// Edits details. If the time changes, the session becomes "rescheduled" and remembers when it was.
async function update(id, v) {
  return db.tx(async q => {
    const s = await q.one(`select * from academy.class_sessions where id = $1 for update`, [id]);
    if (!s) throw notFound();
    if (s.status === 'cancelled') throw conflict('classes.cancelled_locked');
    const moved = new Date(s.starts_at).getTime() !== new Date(v.starts_at).getTime() || new Date(s.ends_at).getTime() !== new Date(v.ends_at).getTime();
    try {
      await q.query(
        `update academy.class_sessions set title = $2, description = $3, starts_at = $4, ends_at = $5, meeting_url = $6, location = $7,
                status = case when $8 then 'rescheduled' else status end,
                previous_starts_at = case when $8 then $9::timestamptz else previous_starts_at end
          where id = $1`,
        [id, v.title, v.description, v.starts_at, v.ends_at, v.meeting_url, v.location, moved, s.starts_at]);
    } catch (err) { if (err.code === '23505') throw conflict('classes.duplicate_time'); throw err; }
    return { ...s, moved };
  });
}

async function setStatus(id, status, reason) {
  const s = await get(id);
  if (s.status === 'cancelled' && status !== 'cancelled') throw conflict('classes.cancelled_locked');
  await db.query(`update academy.class_sessions set status = $2, cancel_reason = case when $2 = 'cancelled' then $3 else cancel_reason end where id = $1`, [id, status, reason]);
  return s;
}

// ---------------------------------------------------------------- attendance
const roster = (sessionId) => db.many(
  `select e.id as enrollment_id, u.id as user_id, u.full_name, u.email, a.status, a.note, a.marked_at
     from academy.class_sessions s
     join academy.enrollments e on e.cohort_id = s.cohort_id and e.status in ('active', 'completed')
     join academy.users u on u.id = e.user_id
     left join academy.attendance a on a.session_id = s.id and a.enrollment_id = e.id
    where s.id = $1 order by u.full_name`, [sessionId]);

const ATTENDANCE = ['present', 'absent', 'late', 'excused'];

// marks: [{ enrollmentId, status, note }]. Unchanged rows are left alone; every change is recorded in the history.
async function markAttendance(actor, sessionId, marks) {
  return db.tx(async q => {
    const s = await q.one(`select id, cohort_id, status, now() >= starts_at - interval '30 minutes' as open from academy.class_sessions where id = $1 for update`, [sessionId]);
    if (!s) throw notFound();
    if (s.status === 'cancelled') throw conflict('classes.cancelled_locked');
    if (!s.open) throw conflict('classes.attendance_not_open'); // opens 30 minutes before the class starts
    const allowed = new Set((await q.many(`select id from academy.enrollments where cohort_id = $1 and status in ('active', 'completed')`, [s.cohort_id])).map(r => r.id));
    let changed = 0;
    for (const m of marks) {
      if (!allowed.has(m.enrollmentId) || !ATTENDANCE.includes(m.status)) continue;
      const cur = await q.one(`select status, note from academy.attendance where session_id = $1 and enrollment_id = $2`, [s.id, m.enrollmentId]);
      if (cur && cur.status === m.status && (cur.note || null) === (m.note || null)) continue;
      await q.query(
        `insert into academy.attendance (session_id, enrollment_id, cohort_id, status, note, marked_by) values ($1, $2, $3, $4, $5, $6)
         on conflict (session_id, enrollment_id) do update set status = excluded.status, note = excluded.note, marked_by = excluded.marked_by, marked_at = now()`,
        [s.id, m.enrollmentId, s.cohort_id, m.status, m.note || null, actor.id]);
      await q.query(`insert into academy.attendance_history (session_id, enrollment_id, old_status, new_status, note, actor_id) values ($1, $2, $3, $4, $5, $6)`,
        [s.id, m.enrollmentId, cur ? cur.status : null, m.status, m.note || null, actor.id]);
      changed++;
    }
    return changed;
  });
}

const attendanceHistory = sessionId => db.many(
  `select h.*, u.full_name as student_name, a.full_name as actor_name from academy.attendance_history h
     join academy.enrollments e on e.id = h.enrollment_id join academy.users u on u.id = e.user_id
     left join academy.users a on a.id = h.actor_id where h.session_id = $1 order by h.id desc limit 200`, [sessionId]);

// A student's own attendance in one enrollment.
const attendanceForEnrollment = enrollmentId => db.many(
  `select s.id, s.starts_at, s.ends_at, s.title, ${EFFECTIVE} as effective_status, s.status as session_status, a.status, a.note
     from academy.class_sessions s join academy.enrollments e on e.cohort_id = s.cohort_id and e.id = $1
     left join academy.attendance a on a.session_id = s.id and a.enrollment_id = e.id
    where s.status <> 'cancelled' and s.starts_at <= now() order by s.starts_at desc`, [enrollmentId]);

// Summary per student for a cohort: counts per status over sessions that have taken place.
const attendanceSummary = cohortId => db.many(
  `select e.id as enrollment_id, u.full_name,
          count(a.*) filter (where a.status = 'present')::int as present, count(a.*) filter (where a.status = 'late')::int as late,
          count(a.*) filter (where a.status = 'absent')::int as absent, count(a.*) filter (where a.status = 'excused')::int as excused,
          (select count(*) from academy.class_sessions s where s.cohort_id = e.cohort_id and s.status <> 'cancelled' and s.starts_at <= now())::int as held
     from academy.enrollments e join academy.users u on u.id = e.user_id
     left join academy.attendance a on a.enrollment_id = e.id
    where e.cohort_id = $1 and e.status in ('active', 'completed') group by e.id, u.full_name order by u.full_name`, [cohortId]);

// ---------------------------------------------------------------- announcements
async function announce(actor, v) {
  return (await db.one(
    `insert into academy.announcements (scope, course_id, cohort_id, title, body, status, published_at, created_by)
     values ($1, $2, $3, $4, $5, 'published', now(), $6) returning *`,
    [v.scope, v.scope === 'global' ? null : v.course_id, v.scope === 'cohort' ? v.cohort_id : null, v.title, v.body, actor.id]));
}
const archiveAnnouncement = id => db.query(`update academy.announcements set status = 'archived' where id = $1`, [id]);
const getAnnouncement = async id => { const a = await db.one(`select * from academy.announcements where id = $1`, [id]); if (!a) throw notFound(); return a; };

// What a student sees: platform-wide, their course, and their own cohort.
const announcementsForStudent = (userId, { courseId = null, limit = 10 } = {}) => db.many(
  `select an.*, u.full_name as author, c.slug as course_slug from academy.announcements an
     left join academy.users u on u.id = an.created_by left join academy.courses c on c.id = an.course_id
    where an.status = 'published' and (
          an.scope = 'global'
       or (an.scope = 'course' and an.course_id in (select course_id from academy.enrollments where user_id = $1 and status in ('active', 'completed')))
       or (an.scope = 'cohort' and an.cohort_id in (select cohort_id from academy.enrollments where user_id = $1 and status in ('active', 'completed'))))
      ${courseId ? 'and (an.scope = \'global\' or an.course_id = $3)' : ''}
    order by an.published_at desc limit $2`, courseId ? [userId, limit, courseId] : [userId, limit]);

const announcementsForStaff = ({ courseIds = null, limit = 50 } = {}) => db.many(
  `select an.*, u.full_name as author, en.title as course_title, co.name as cohort_name from academy.announcements an
     left join academy.users u on u.id = an.created_by left join academy.course_translations en on en.course_id = an.course_id and en.locale = 'en'
     left join academy.cohorts co on co.id = an.cohort_id
    where an.status = 'published' ${courseIds ? 'and an.course_id = any($2::uuid[])' : ''} order by an.published_at desc limit $1`,
  courseIds ? [limit, courseIds] : [limit]);

module.exports = {
  toInstant, toLocal, generateFromSchedule, forCohort, upcomingFor, inRange, get, create, update, setStatus, roster, ATTENDANCE, markAttendance, attendanceHistory,
  attendanceForEnrollment, attendanceSummary, announce, archiveAnnouncement, getAnnouncement, announcementsForStudent, announcementsForStaff,
};
