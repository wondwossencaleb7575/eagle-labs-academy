'use strict';
const db = require('../db');
const { badRequest, notFound } = require('../lib/errors');
const { cohortsFor, SEAT_STATUSES } = require('./courses');

async function list({ courseId = '', status = '' } = {}) {
  const params = [], where = [];
  if (courseId) { params.push(courseId); where.push(`co.course_id = $${params.length}`); }
  if (status) { params.push(status); where.push(`co.status = $${params.length}`); }
  return db.many(
    `select co.*, en.title as course_title, c.slug as course_slug,
            (select count(*) from academy.enrollments e where e.cohort_id = co.id and e.status in ${SEAT_STATUSES})::int as seats_taken,
            (select count(*) from academy.enrollments e where e.cohort_id = co.id and e.status in ('submitted', 'info_requested'))::int as pending
       from academy.cohorts co
       join academy.courses c on c.id = co.course_id
       left join academy.course_translations en on en.course_id = c.id and en.locale = 'en'
       ${where.length ? `where ${where.join(' and ')}` : ''}
      order by case co.status when 'active' then 0 when 'planned' then 1 when 'completed' then 2 else 3 end, co.starts_on nulls last`,
    params);
}

async function get(id) {
  const base = await db.one(`select co.course_id from academy.cohorts co where co.id = $1`, [id]);
  if (!base) throw notFound();
  const [cohort] = (await cohortsFor([base.course_id], { publicOnly: false })).filter(c => c.id === id);
  cohort.course = await db.one(
    `select c.id, c.slug, c.delivery_mode, c.languages, c.schedule_days, c.status, en.title
       from academy.courses c left join academy.course_translations en on en.course_id = c.id and en.locale = 'en' where c.id = $1`,
    [base.course_id]);
  return cohort;
}

async function save(q, id, v, userId) {
  if (id) {
    const cur = await q.one(
      `select co.id, co.course_id, (select count(*) from academy.enrollments e where e.cohort_id = co.id and e.status in ${SEAT_STATUSES})::int as taken
         from academy.cohorts co where co.id = $1 for update`, [id]);
    if (!cur) throw notFound();
    if (cur.course_id !== v.course_id) {
      const used = await q.one(`select 1 from academy.enrollments where cohort_id = $1 limit 1`, [id]);
      if (used) throw badRequest('admin.cohorts.course_locked');
    }
    if (v.capacity < cur.taken) throw badRequest('admin.cohorts.capacity_below_taken', { taken: cur.taken });
    await q.query(
      `update academy.cohorts set course_id = $2, name = $3, starts_on = $4, ends_on = $5, delivery_mode = $6, languages = $7, location = $8,
              capacity = $9, enrollment_status = $10, enrollment_deadline = $11, status = $12 where id = $1`,
      [id, v.course_id, v.name, v.starts_on, v.ends_on, v.delivery_mode, v.languages, v.location, v.capacity, v.enrollment_status,
        v.enrollment_deadline, v.status]);
  } else {
    id = (await q.one(
      `insert into academy.cohorts (course_id, name, starts_on, ends_on, delivery_mode, languages, location, capacity, enrollment_status,
                                    enrollment_deadline, status, created_by)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) returning id`,
      [v.course_id, v.name, v.starts_on, v.ends_on, v.delivery_mode, v.languages, v.location, v.capacity, v.enrollment_status,
        v.enrollment_deadline, v.status, userId])).id;
  }
  await q.query(`delete from academy.cohort_schedule_slots where cohort_id = $1`, [id]);
  for (const s of v.slots) {
    await q.query(`insert into academy.cohort_schedule_slots (cohort_id, weekday, start_time, end_time) values ($1, $2, $3, $4)`,
      [id, s.weekday, s.start, s.end]);
  }
  await q.query(`delete from academy.cohort_instructors where cohort_id = $1`, [id]);
  for (const e of v.instructors) {
    const ok = await q.one(`select 1 from academy.user_roles where user_id = $1 and role = 'instructor'`, [e.userId]);
    if (!ok) throw badRequest('admin.not_an_instructor');
    await q.query(`insert into academy.cohort_instructors (cohort_id, user_id, role) values ($1, $2, $3)`, [id, e.userId, e.role]);
  }
  return id;
}

module.exports = { list, get, save };
