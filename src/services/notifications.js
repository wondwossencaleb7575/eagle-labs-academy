'use strict';
// In-platform notifications, with optional email when an email service is configured.
// Text is produced per recipient language by a builder: (t, locale) => ({ title, body }).
// Group emails (an announcement to a cohort) are sent as ONE message with the recipients in BCC, so a
// serverless request never waits for dozens of separate SMTP sends and recipients never see each other's address.
const db = require('../db');
const config = require('../config');
const mailer = require('./mailer');
const { translate } = require('../i18n');

async function notify(userIds, { kind, link = null, build, email = false }) {
  const ids = [...new Set(userIds.filter(Boolean))];
  if (!ids.length) return 0;
  const users = await db.many(`select id, email, locale, status from academy.users where id = any($1::uuid[]) and status = 'active'`, [ids]);
  const byLocale = { en: [], am: [] };
  for (const u of users) (byLocale[u.locale] || byLocale.en).push(u);
  for (const [locale, list] of Object.entries(byLocale)) {
    if (!list.length) continue;
    const t = (k, v) => translate(locale, k, v);
    const { title, body } = build(t, locale);
    const rows = await db.many(
      `insert into academy.notifications (user_id, kind, title, body, link)
       select u, $2, $3, $4, $5 from unnest($1::uuid[]) as u returning id`,
      [list.map(u => u.id), kind, String(title).slice(0, 300), body ? String(body).slice(0, 2000) : null, link ? `/${locale}${link}` : null]);
    if (email && config.mail.configured) {
      const text = `${body || ''}${link ? `\n\n${config.appUrl}/${locale}${link}` : ''}\n\n${t('brand.name')}`;
      for (let i = 0; i < list.length; i += 50) {
        const chunk = list.slice(i, i + 50);
        const ok = await mailer.send(chunk.length === 1 ? { to: chunk[0].email, subject: title, text } : { to: config.mail.from, bcc: chunk.map(u => u.email), subject: title, text });
        if (ok) await db.query(`update academy.notifications set emailed_at = now() where id = any($1::uuid[])`, [rows.slice(i, i + 50).map(r => r.id)]);
      }
    }
  }
  return users.length;
}

const list = (userId, { limit = 50, before = null } = {}) => db.many(
  `select * from academy.notifications where user_id = $1 ${before ? 'and created_at < $3' : ''} order by created_at desc limit $2`,
  before ? [userId, limit, before] : [userId, limit]);
const unreadCount = async userId => (await db.one(`select count(*)::int as n from academy.notifications where user_id = $1 and read_at is null`, [userId])).n;
const markRead = (userId, id) => db.query(`update academy.notifications set read_at = coalesce(read_at, now()) where id = $1 and user_id = $2`, [id, userId]);
const markAllRead = userId => db.query(`update academy.notifications set read_at = now() where user_id = $1 and read_at is null`, [userId]);

// Students of a cohort (active learners) and the people who teach it.
const cohortStudentIds = async cohortId => (await db.many(`select user_id from academy.enrollments where cohort_id = $1 and status = 'active'`, [cohortId])).map(r => r.user_id);
const courseStudentIds = async courseId => (await db.many(`select user_id from academy.enrollments where course_id = $1 and status = 'active'`, [courseId])).map(r => r.user_id);
const cohortTeacherIds = async cohortId => (await db.many(
  `select ci.user_id from academy.cohort_instructors ci where ci.cohort_id = $1
   union select ci.user_id from academy.course_instructors ci join academy.cohorts co on co.course_id = ci.course_id where co.id = $1`, [cohortId])).map(r => r.user_id);

module.exports = { notify, list, unreadCount, markRead, markAllRead, cohortStudentIds, courseStudentIds, cohortTeacherIds };
