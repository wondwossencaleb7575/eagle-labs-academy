'use strict';
// Enrollment applications.
//   student: apply -> submitted;  reply (info_requested -> submitted);  withdraw (submitted | info_requested | approved -> withdrawn)
//   staff:   request_info (submitted | info_requested -> info_requested);  approve (-> approved, capacity-checked under a lock);
//            reject (submitted | info_requested -> rejected);  cancel (approved | active -> cancelled)
//            activate (approved -> active) WITHOUT a payment: an audited override with a reason (e.g. scholarship).
//            Normal activation happens when a payment is approved (services/payments.js).
//            complete (active -> completed)
// Approval does NOT grant course access. Only 'active' (and later 'completed') gives access to course content.
const db = require('../db');
const config = require('../config');
const { AppError, badRequest, conflict, notFound } = require('../lib/errors');
const { SEAT_STATUSES } = require('./courses');

const OPEN = ['submitted', 'info_requested', 'approved', 'active'];
const STAFF_ACTIONS = {
  request_info: { from: ['submitted', 'info_requested'], to: 'info_requested', needsMessage: true },
  approve: { from: ['submitted', 'info_requested'], to: 'approved' },
  reject: { from: ['submitted', 'info_requested'], to: 'rejected' },
  cancel: { from: ['approved', 'active'], to: 'cancelled' },
  activate: { from: ['approved'], to: 'active', needsMessage: true }, // override without a payment (e.g. scholarship): reason required
  complete: { from: ['active'], to: 'completed' },
};
const PAYMENT_METHODS = ['manual', 'cash', 'bank_transfer', 'telebirr', 'chapa'];
const STUDENT_ACTIONS = {
  reply: { from: ['info_requested'], to: 'submitted', needsMessage: true },
  withdraw: { from: ['submitted', 'info_requested', 'approved'], to: 'withdrawn' },
};

async function apply(user, v) {
  if (config.requireEmailVerification && !user.email_verified_at) throw new AppError(403, 'apply.verify_first');
  try {
    return await db.tx(async q => {
      const cohort = await q.one(
        `select co.*, c.status as course_status,
                (co.enrollment_deadline is not null and co.enrollment_deadline < (now() at time zone co.timezone)::date) as deadline_passed,
                (select count(*) from academy.enrollments e where e.cohort_id = co.id and e.status in ${SEAT_STATUSES})::int as seats_taken
           from academy.cohorts co join academy.courses c on c.id = co.course_id where co.id = $1`, [v.cohort_id]);
      if (!cohort || cohort.course_status !== 'published') throw notFound('apply.unavailable');
      if (cohort.enrollment_status !== 'open' || !['planned', 'active'].includes(cohort.status) || cohort.deadline_passed) throw conflict('apply.closed');
      if (cohort.seats_taken >= cohort.capacity) throw conflict('apply.full');

      const plans = await q.many(`select * from academy.course_price_plans where course_id = $1 and is_active`, [cohort.course_id]);
      let plan = null;
      if (plans.length) {
        plan = plans.find(p => p.id === v.price_plan_id);
        if (!plan) throw badRequest('apply.choose_plan');
      }
      const row = await q.one(
        `insert into academy.enrollments (user_id, cohort_id, course_id, price_plan_id, quoted_amount, quoted_currency, quoted_months,
                                          preferred_language, experience, motivation, has_laptop)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) returning id`,
        [user.id, cohort.id, cohort.course_id, plan?.id || null, plan?.amount ?? null, plan?.currency ?? null,
          plan ? (plan.kind === 'monthly' ? 1 : plan.months) : null, v.preferred_language, v.experience, v.motivation, v.has_laptop]);
      await q.query(`insert into academy.enrollment_events (enrollment_id, from_status, to_status, actor_id) values ($1, null, 'submitted', $2)`,
        [row.id, user.id]);
      // Optional (Settings > Enrollment): approve at once while a seat is free. The cohort row is locked so two
      // simultaneous applications cannot both take the last seat.
      if (await require('./settings').get('enrollment.auto_approve')) {
        await q.one(`select id from academy.cohorts where id = $1 for update`, [cohort.id]);
        const taken = (await q.one(`select count(*)::int as n from academy.enrollments where cohort_id = $1 and status in ${SEAT_STATUSES}`, [cohort.id])).n;
        if (taken < cohort.capacity) {
          await q.query(`update academy.enrollments set status = 'approved', decided_at = now() where id = $1`, [row.id]);
          await q.query(`insert into academy.enrollment_events (enrollment_id, from_status, to_status, actor_id, message) values ($1, 'submitted', 'approved', null, 'Approved automatically')`, [row.id]);
        }
      }
      return row.id;
    });
  } catch (err) {
    if (err.code === '23505') throw conflict('apply.duplicate');
    throw err;
  }
}

async function transition(actor, id, action, message, { asStaff }) {
  const rule = (asStaff ? STAFF_ACTIONS : STUDENT_ACTIONS)[action];
  if (!rule) throw badRequest('errors.invalid_action');
  if (rule.needsMessage && !message) throw badRequest('applications.message_required');
  return db.tx(async q => {
    const e = await q.one(`select * from academy.enrollments where id = $1 for update`, [id]);
    if (!e) throw notFound();
    if (!asStaff && e.user_id !== actor.id) throw notFound(); // students only ever see their own applications
    if (!rule.from.includes(e.status)) throw conflict('applications.wrong_status');

    if (action === 'approve') {
      // Lock the cohort so two simultaneous approvals cannot overfill it.
      const co = await q.one(`select capacity from academy.cohorts where id = $1 for update`, [e.cohort_id]);
      const taken = (await q.one(`select count(*)::int as n from academy.enrollments where cohort_id = $1 and status in ${SEAT_STATUSES}`, [e.cohort_id])).n;
      if (taken >= co.capacity) throw conflict('applications.cohort_full');
    }
    const decided = asStaff && ['approved', 'rejected', 'cancelled', 'active'].includes(rule.to);
    await q.query(
      `update academy.enrollments set status = $2,
              decision_message = case when $3 then coalesce($4, decision_message) else decision_message end,
              decided_by = case when $5 then $6::uuid else decided_by end,
              decided_at = case when $5 then now() else decided_at end
        where id = $1`,
      [id, rule.to, asStaff, message, decided, actor.id]);
    await q.query(`insert into academy.enrollment_events (enrollment_id, from_status, to_status, actor_id, message) values ($1, $2, $3, $4, $5)`,
      [id, e.status, rule.to, actor.id, message]);
    return { ...e, from: e.status, status: rule.to };
  });
}

const staffAction = (actor, id, action, message) => transition(actor, id, action, message, { asStaff: true });
const studentAction = (actor, id, action, message) => transition(actor, id, action, message, { asStaff: false });

const selectWith = (extra = '') => `
  select ${extra} e.id, e.status, e.created_at, e.updated_at, e.quoted_amount, e.quoted_currency, e.quoted_months, e.decision_message,
         e.user_id, e.cohort_id, e.course_id, u.full_name, u.email,
         co.name as cohort_name, co.starts_on, co.ends_on, c.slug as course_slug,
         en.title as course_title_en, coalesce(nullif(am.title, ''), en.title) as course_title_am
    from academy.enrollments e
    join academy.users u on u.id = e.user_id
    join academy.cohorts co on co.id = e.cohort_id
    join academy.courses c on c.id = e.course_id
    left join academy.course_translations en on en.course_id = c.id and en.locale = 'en'
    left join academy.course_translations am on am.course_id = c.id and am.locale = 'am'`;
const LIST_SELECT = selectWith();

const forUser = userId => db.many(`${LIST_SELECT} where e.user_id = $1 order by e.created_at desc`, [userId]);

async function adminList({ status = '', courseId = '', cohortId = '', q = '', page = 1, perPage = 30 } = {}) {
  const params = [], where = [];
  if (status) { params.push(status); where.push(`e.status = $${params.length}`); }
  if (courseId) { params.push(courseId); where.push(`e.course_id = $${params.length}`); }
  if (cohortId) { params.push(cohortId); where.push(`e.cohort_id = $${params.length}`); }
  if (q) { params.push(`%${q.replace(/[\\%_]/g, m => `\\${m}`)}%`); where.push(`(u.full_name ilike $${params.length} or u.email ilike $${params.length})`); }
  params.push(perPage + 1, (page - 1) * perPage);
  return db.many(`${LIST_SELECT} ${where.length ? `where ${where.join(' and ')}` : ''}
    order by case e.status when 'submitted' then 0 when 'info_requested' then 1 else 2 end, e.created_at desc
    limit $${params.length - 1} offset $${params.length}`, params);
}

async function get(id) {
  const e = await db.one(
    `${selectWith(`e.price_plan_id, e.preferred_language, e.experience, e.motivation, e.has_laptop, e.internal_note, e.decided_at, u.phone,`)} where e.id = $1`, [id]);
  if (!e) return null;
  e.events = await db.many(
    `select ev.*, u.full_name as actor_name from academy.enrollment_events ev left join academy.users u on u.id = ev.actor_id
      where ev.enrollment_id = $1 order by ev.id`, [id]);
  e.cohort = await db.one(
    `select co.*, (select count(*) from academy.enrollments x where x.cohort_id = co.id and x.status in ${SEAT_STATUSES})::int as seats_taken
       from academy.cohorts co where co.id = $1`, [e.cohort_id]);
  return e;
}

async function getForUser(id, userId) {
  const e = await get(id);
  if (!e || e.user_id !== userId) throw notFound();
  delete e.internal_note; // staff-only
  return e;
}

const setInternalNote = (id, note) => db.query(`update academy.enrollments set internal_note = $2 where id = $1`, [id, note]);

// Whether the user already holds an open application for any cohort of this course (shown on the course page).
const openForCourse = (userId, courseId) => db.many(
  `select id, cohort_id, status from academy.enrollments where user_id = $1 and course_id = $2 and status = any($3)`, [userId, courseId, OPEN]);

module.exports = { PAYMENT_METHODS, apply, staffAction, studentAction, forUser, adminList, get, getForUser, setInternalNote, openForCourse, STAFF_ACTIONS, STUDENT_ACTIONS };
