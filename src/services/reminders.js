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

// Class reminders: one per student per session, for sessions starting in the next 30 hours (the job runs early each
// morning, Addis Ababa time). The link carries the session id, which is how a second run knows it was already sent.
async function sendClassReminders() {
  const rows = await db.many(
    `select s.id as session_id, s.starts_at, s.title, s.meeting_url, s.location, c.slug, co.name as cohort_name, e.user_id
       from academy.class_sessions s
       join academy.cohorts co on co.id = s.cohort_id
       join academy.courses c on c.id = co.course_id
       join academy.enrollments e on e.cohort_id = s.cohort_id and e.status = 'active'
      where s.status in ('scheduled', 'rescheduled') and s.starts_at between now() and now() + interval '30 hours'
        and not exists (select 1 from academy.notifications n where n.user_id = e.user_id and n.kind = 'session.reminder'
                         and n.link like '%#session-' || s.id::text)
      limit 3000`);
  for (const r of rows) {
    const when = new Intl.DateTimeFormat('en-GB', { weekday: 'long', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Africa/Addis_Ababa' }).format(r.starts_at);
    await notifications.notify([r.user_id], {
      kind: 'session.reminder', link: `/learn/${r.slug}/classes#session-${r.session_id}`, email: true,
      build: t => ({ title: t('notify.class_reminder', { when }), body: [r.cohort_name, r.title, r.meeting_url || r.location].filter(Boolean).join(' · ') }),
    });
  }
  return rows.length;
}

module.exports = { sendDeadlineReminders, sendClassReminders };
