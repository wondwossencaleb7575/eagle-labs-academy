'use strict';
// Daily job (Vercel Cron, /api/cron/cleanup): remind active students of assignments due within the next 48 hours that
// they have not submitted yet. Each student is reminded at most once per assignment (deadline_reminders).
const db = require('../db');
const notifications = require('./notifications');

async function sendDeadlineReminders() {
  const due = await db.many(
    `select a.id as assignment_id, a.title_en, a.title_am, c.slug, e.id as enrollment_id, e.user_id, d.due_at
       from academy.assignment_deadlines d
       join academy.assignments a on a.id = d.assignment_id and a.status = 'published'
       join academy.courses c on c.id = a.course_id
       join academy.enrollments e on e.cohort_id = d.cohort_id and e.course_id = a.course_id and e.status = 'active'
      where d.due_at between now() and now() + interval '48 hours'
        and not exists (select 1 from academy.submissions s where s.assignment_id = a.id and s.enrollment_id = e.id)
        and not exists (select 1 from academy.deadline_reminders r where r.assignment_id = a.id and r.enrollment_id = e.id)
      limit 2000`);
  for (const r of due) {
    await notifications.notify([r.user_id], {
      kind: 'deadline.reminder', link: `/learn/${r.slug}/assignments/${r.assignment_id}`, email: true,
      build: (t, locale) => ({ title: t('notify.deadline', { title: locale === 'am' && r.title_am ? r.title_am : r.title_en }), body: t('notify.deadline_body') }),
    });
    await db.query(`insert into academy.deadline_reminders (assignment_id, enrollment_id) values ($1, $2) on conflict do nothing`, [r.assignment_id, r.enrollment_id]);
  }
  return due.length;
}

module.exports = { sendDeadlineReminders };
