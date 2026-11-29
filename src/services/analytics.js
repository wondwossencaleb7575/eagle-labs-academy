'use strict';
// Business analytics, computed from the live records (no stored or estimated figures).
//
// Financial reporting rules (also in docs/OPERATIONS.md):
//   * Payment submitted  = a payment report exists (pending / under review). Never counted as revenue.
//   * Payment verified   = status approved (or later refunded). Gross revenue is counted on the VERIFICATION date.
//   * Refund recorded    = a row in refunds, counted on the refund date (it can fall in a later period than the payment).
//   * Net revenue        = gross verified - refunds, per currency. Currencies are never added together.
//   * Rejected / cancelled payments are never revenue.
// Dates are grouped in Addis Ababa time. Amounts stay numeric strings from PostgreSQL (no floating point).
const db = require('../db');

const TZ = 'Africa/Addis_Ababa';
// [from, to] inclusive local dates -> SQL fragment on a timestamptz column, using two parameters
const range = (col, a, b) => `${col} >= ($${a}::date)::timestamp at time zone '${TZ}' and ${col} < (($${b}::date + 1)::timestamp at time zone '${TZ}')`;

function defaultRange() {
  const now = new Date(Date.now() + 3 * 3600e3);
  const to = now.toISOString().slice(0, 10);
  const from = new Date(Date.UTC(now.getUTCFullYear() - 1, now.getUTCMonth() + 1, 1)).toISOString().slice(0, 10);
  return { from, to };
}

async function overview() {
  return db.one(`
    select
      (select count(*) from academy.users)::int as users,
      (select count(distinct user_id) from academy.enrollments where status = 'active')::int as active_students,
      (select count(*) from academy.user_roles where role = 'instructor')::int as instructors,
      (select count(*) from academy.courses where status = 'published')::int as published_courses,
      (select count(*) from academy.cohorts where status in ('planned', 'active'))::int as active_cohorts,
      (select count(*) from academy.enrollments)::int as enrollments,
      (select count(*) from academy.enrollments where status in ('submitted', 'info_requested'))::int as pending_applications,
      (select count(*) from academy.enrollments where status = 'approved')::int as approved_unpaid,
      (select count(*) from academy.payments where status in ('pending', 'under_review'))::int as payments_waiting,
      (select count(*) from academy.certificates where revoked_at is null)::int as certificates`);
}

// Totals per currency for the period, plus breakdowns.
async function revenue({ from, to, courseId = null }) {
  const cf = courseId ? 'and p.course_id = $3' : '';
  const params = courseId ? [from, to, courseId] : [from, to];
  const totals = await db.many(`
    with g as (select p.currency, sum(p.amount) as gross, count(*)::int as n from academy.payments p
                where p.status in ('approved', 'refunded') and ${range('p.verified_at', 1, 2)} ${cf} group by 1),
         r as (select p.currency, sum(rf.amount) as refunds from academy.refunds rf join academy.payments p on p.id = rf.payment_id
                where ${range('rf.created_at', 1, 2)} ${cf} group by 1),
         w as (select p.currency, sum(p.amount) as pending, count(*)::int as pending_n from academy.payments p
                where p.status in ('pending', 'under_review') ${cf.replace('$3', `$${params.length}`)} group by 1)
    select c.currency, coalesce(g.gross, 0) as gross, coalesce(g.n, 0) as payments, coalesce(r.refunds, 0) as refunds,
           coalesce(g.gross, 0) - coalesce(r.refunds, 0) as net, coalesce(w.pending, 0) as pending, coalesce(w.pending_n, 0) as pending_n
      from (select currency from g union select currency from r union select currency from w) c
      left join g using (currency) left join r using (currency) left join w using (currency)
     order by c.currency`, params);
  const byMonth = await db.many(`
    with g as (select p.currency, to_char(p.verified_at at time zone '${TZ}', 'YYYY-MM') as month, sum(p.amount) as gross
                from academy.payments p where p.status in ('approved', 'refunded') and ${range('p.verified_at', 1, 2)} ${cf} group by 1, 2),
         r as (select p.currency, to_char(rf.created_at at time zone '${TZ}', 'YYYY-MM') as month, sum(rf.amount) as refunds
                from academy.refunds rf join academy.payments p on p.id = rf.payment_id where ${range('rf.created_at', 1, 2)} ${cf} group by 1, 2)
    select coalesce(g.currency, r.currency) as currency, coalesce(g.month, r.month) as month, coalesce(g.gross, 0) as gross,
           coalesce(r.refunds, 0) as refunds, coalesce(g.gross, 0) - coalesce(r.refunds, 0) as net
      from g full join r on r.currency = g.currency and r.month = g.month order by 1, 2`, params);
  const breakdown = dim => db.many(`
    select p.currency, ${dim.select} as label, ${dim.key} as key, sum(p.amount) as gross, coalesce(sum(p.refunded_amount), 0) as refunded,
           sum(p.amount) - coalesce(sum(p.refunded_amount), 0) as net, count(*)::int as payments
      from academy.payments p ${dim.join || ''}
     where p.status in ('approved', 'refunded') and ${range('p.verified_at', 1, 2)} ${cf}
     group by 1, 2, 3 order by 1, net desc`, params);
  const [byCourse, byCohort, byMethod] = await Promise.all([
    breakdown({ select: 't.title', key: 'p.course_id::text', join: `join academy.course_translations t on t.course_id = p.course_id and t.locale = 'en'` }),
    breakdown({ select: `co.name || ' · ' || t.title`, key: 'p.cohort_id::text', join: `join academy.cohorts co on co.id = p.cohort_id join academy.course_translations t on t.course_id = p.course_id and t.locale = 'en'` }),
    breakdown({ select: 'p.method', key: 'p.method' }),
  ]);
  return { totals, byMonth, byCourse, byCohort, byMethod, months: monthsBetween(from, to) };
}

function monthsBetween(from, to) {
  const out = [];
  let [y, m] = from.split('-').map(Number);
  const [ty, tm] = to.split('-').map(Number);
  while (y < ty || (y === ty && m <= tm)) { out.push(`${y}-${String(m).padStart(2, '0')}`); m++; if (m > 12) { m = 1; y++; } if (out.length > 60) break; }
  return out;
}

async function students({ from, to, courseId = null }) {
  const cf = courseId ? 'and e.course_id = $3' : '';
  const params = courseId ? [from, to, courseId] : [from, to];
  const [registrations, enrollmentsByMonth, funnel] = await Promise.all([
    db.many(`select to_char(u.created_at at time zone '${TZ}', 'YYYY-MM') as month, count(*)::int as n from academy.users u
              join academy.user_roles r on r.user_id = u.id and r.role = 'student' where ${range('u.created_at', 1, 2)} group by 1 order by 1`, [from, to]),
    db.many(`select to_char(e.created_at at time zone '${TZ}', 'YYYY-MM') as month, count(*)::int as n from academy.enrollments e
              where ${range('e.created_at', 1, 2)} ${cf} group by 1 order by 1`, params),
    db.one(`select count(*)::int as applied,
                   count(*) filter (where e.status in ('approved', 'active', 'completed'))::int as accepted,
                   count(*) filter (where e.status in ('active', 'completed'))::int as paid,
                   count(*) filter (where e.status = 'completed')::int as completed
              from academy.enrollments e where ${range('e.created_at', 1, 2)} ${cf}`, params),
  ]);
  return { registrations, enrollmentsByMonth, funnel, months: monthsBetween(from, to) };
}

// Per course: demand, capacity use, completion, engagement. All counts are over current data (not the date range),
// except "applications in period".
async function courses({ from, to }) {
  return db.many(`
    select c.id, t.title,
      (select count(*) from academy.enrollments e where e.course_id = c.id and ${range('e.created_at', 1, 2)})::int as applications,
      (select count(*) from academy.enrollments e where e.course_id = c.id and e.status = 'active')::int as active,
      (select count(*) from academy.enrollments e where e.course_id = c.id and e.status = 'completed')::int as completed,
      (select count(*) from academy.cohorts co where co.course_id = c.id and co.status in ('planned', 'active'))::int as cohorts,
      (select coalesce(sum(co.capacity), 0) from academy.cohorts co where co.course_id = c.id and co.status in ('planned', 'active'))::int as capacity,
      (select count(*) from academy.enrollments e join academy.cohorts co on co.id = e.cohort_id
        where e.course_id = c.id and co.status in ('planned', 'active') and e.status in ('approved', 'active', 'completed'))::int as seats_taken,
      (select count(*) from academy.lessons l join academy.course_modules m on m.id = l.module_id
        where l.course_id = c.id and l.status = 'published' and m.status = 'published')::int as lessons,
      (select count(*) from academy.lesson_progress lp join academy.enrollments e on e.id = lp.enrollment_id
         join academy.lessons l on l.id = lp.lesson_id join academy.course_modules m on m.id = l.module_id
        where e.course_id = c.id and e.status in ('active', 'completed') and l.status = 'published' and m.status = 'published')::int as lessons_done,
      (select count(*) from academy.assignments a where a.course_id = c.id and a.status = 'published')::int as assignments,
      (select count(*) from academy.submissions s join academy.enrollments e on e.id = s.enrollment_id join academy.assignments a on a.id = s.assignment_id
        where e.course_id = c.id and e.status in ('active', 'completed') and a.status = 'published')::int as submissions,
      (select count(*) from academy.attendance a join academy.class_sessions s on s.id = a.session_id join academy.cohorts co on co.id = s.cohort_id
        where co.course_id = c.id and a.status in ('present', 'late'))::int as attended,
      (select count(*) from academy.attendance a join academy.class_sessions s on s.id = a.session_id join academy.cohorts co on co.id = s.cohort_id
        where co.course_id = c.id and a.status in ('present', 'late', 'absent'))::int as attendance_marked
    from academy.courses c join academy.course_translations t on t.course_id = c.id and t.locale = 'en'
    where c.status <> 'archived' order by t.title`, [from, to]);
}

// ---------------------------------------------------------------- CSV reports
// Spreadsheet formula injection: any cell starting with = + - @ (or tab / CR) is prefixed with an apostrophe.
function csv(rows, columns) {
  const cell = v => {
    let s = v == null ? '' : v instanceof Date ? v.toISOString() : String(v);
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return '﻿' + [columns.map(c => cell(c[0])).join(','), ...rows.map(r => columns.map(c => cell(typeof c[1] === 'function' ? c[1](r) : r[c[1]])).join(','))].join('\r\n') + '\r\n';
}

const REPORTS = {
  payments: async ({ from, to, courseId }) => ({
    rows: await db.many(`
      select p.id, p.submitted_at, p.verified_at, p.status, p.amount, p.refunded_amount, p.currency, p.method, p.provider_reference,
             r.number as receipt, u.full_name, u.email, t.title as course, co.name as cohort, p.period_start, p.period_end
        from academy.payments p join academy.users u on u.id = p.user_id join academy.cohorts co on co.id = p.cohort_id
        join academy.course_translations t on t.course_id = p.course_id and t.locale = 'en' left join academy.receipts r on r.payment_id = p.id
       where ${range('p.submitted_at', 1, 2)} ${courseId ? 'and p.course_id = $3' : ''} order by p.submitted_at`, courseId ? [from, to, courseId] : [from, to]),
    columns: [['Payment ID', 'id'], ['Submitted', 'submitted_at'], ['Verified', 'verified_at'], ['Status', 'status'], ['Amount', 'amount'], ['Refunded', 'refunded_amount'],
      ['Currency', r => r.currency.trim()], ['Method', 'method'], ['Reference', 'provider_reference'], ['Receipt', 'receipt'], ['Student', 'full_name'], ['Email', 'email'],
      ['Course', 'course'], ['Cohort', 'cohort'], ['Period start', 'period_start'], ['Period end', 'period_end']],
  }),
  revenue: async ({ from, to, courseId }) => {
    const r = await revenue({ from, to, courseId });
    return { rows: r.byMonth, columns: [['Currency', x => x.currency.trim()], ['Month', 'month'], ['Gross verified', 'gross'], ['Refunds', 'refunds'], ['Net', 'net']] };
  },
  refunds: async ({ from, to, courseId }) => ({
    rows: await db.many(`
      select rf.created_at, rf.amount, rf.currency, rf.reason, rf.reference, p.id as payment_id, r.number as receipt, u.full_name, t.title as course
        from academy.refunds rf join academy.payments p on p.id = rf.payment_id join academy.users u on u.id = p.user_id
        join academy.course_translations t on t.course_id = p.course_id and t.locale = 'en' left join academy.receipts r on r.payment_id = p.id
       where ${range('rf.created_at', 1, 2)} ${courseId ? 'and p.course_id = $3' : ''} order by rf.created_at`, courseId ? [from, to, courseId] : [from, to]),
    columns: [['Date', 'created_at'], ['Amount', 'amount'], ['Currency', r => r.currency.trim()], ['Reason', 'reason'], ['Reference', 'reference'],
      ['Payment ID', 'payment_id'], ['Receipt', 'receipt'], ['Student', 'full_name'], ['Course', 'course']],
  }),
  enrollments: async ({ from, to, courseId }) => ({
    rows: await db.many(`
      select e.id, e.created_at, e.status, u.full_name, u.email, t.title as course, co.name as cohort, e.quoted_amount, e.quoted_currency
        from academy.enrollments e join academy.users u on u.id = e.user_id join academy.cohorts co on co.id = e.cohort_id
        join academy.course_translations t on t.course_id = e.course_id and t.locale = 'en'
       where ${range('e.created_at', 1, 2)} ${courseId ? 'and e.course_id = $3' : ''} order by e.created_at`, courseId ? [from, to, courseId] : [from, to]),
    columns: [['Enrollment ID', 'id'], ['Applied', 'created_at'], ['Status', 'status'], ['Student', 'full_name'], ['Email', 'email'], ['Course', 'course'],
      ['Cohort', 'cohort'], ['Price', 'quoted_amount'], ['Currency', r => (r.quoted_currency || '').trim()]],
  }),
  courses: async ({ from, to }) => ({
    rows: await courses({ from, to }),
    columns: [['Course', 'title'], ['Applications in period', 'applications'], ['Active', 'active'], ['Completed', 'completed'], ['Open cohorts', 'cohorts'],
      ['Seats taken', 'seats_taken'], ['Capacity', 'capacity'], ['Lessons', 'lessons'], ['Lesson completions', 'lessons_done'],
      ['Assignment submissions', 'submissions'], ['Attended', 'attended'], ['Attendance marked', 'attendance_marked']],
  }),
  certificates: async ({ from, to, courseId }) => ({
    rows: await db.many(`
      select c.serial, c.issued_at, c.student_name, c.course_title, c.completed_on, c.revoked_at, c.revocation_reason
        from academy.certificates c where ${range('c.issued_at', 1, 2)} ${courseId ? 'and c.course_id = $3' : ''} order by c.issued_at`, courseId ? [from, to, courseId] : [from, to]),
    columns: [['Certificate ID', 'serial'], ['Issued', 'issued_at'], ['Student', 'student_name'], ['Course', 'course_title'], ['Completed', 'completed_on'],
      ['Revoked', 'revoked_at'], ['Revocation reason', 'revocation_reason']],
  }),
};

async function report(kind, filters) {
  const def = REPORTS[kind];
  if (!def) return null;
  const { rows, columns } = await def(filters);
  return csv(rows, columns);
}

module.exports = { defaultRange, overview, revenue, students, courses, report, csv, REPORTS: Object.keys(REPORTS), monthsBetween };
