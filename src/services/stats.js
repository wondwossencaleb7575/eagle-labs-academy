'use strict';
const db = require('../db');

// Administration overview. Every figure is a live database count; nothing is estimated.
async function overview() {
  return db.one(`
    select
      (select count(*) from academy.users)::int as users,
      (select count(*) from academy.user_roles where role = 'student')::int as students,
      (select count(*) from academy.user_roles where role = 'instructor')::int as instructors,
      (select count(*) from academy.courses where status = 'published')::int as published_courses,
      (select count(*) from academy.cohorts where status in ('planned', 'active'))::int as active_cohorts,
      (select count(*) from academy.cohorts where enrollment_status = 'open' and status in ('planned', 'active'))::int as open_cohorts,
      (select count(*) from academy.enrollments where status = 'submitted')::int as pending_applications,
      (select count(*) from academy.enrollments where status = 'info_requested')::int as awaiting_students,
      (select count(*) from academy.contact_messages where status = 'new')::int as new_messages`);
}

module.exports = { overview };
