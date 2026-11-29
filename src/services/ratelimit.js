'use strict';
// Fixed-window rate limiting stored in the database, so it holds across serverless function instances.
const db = require('../db');
const { tooMany } = require('../lib/errors');

const LIMITS = {
  login_ip: [40, 900],        // sign-in attempts per network address per 15 minutes (a classroom may share one address)
  login_email: [8, 900],      // per account per 15 minutes
  register_ip: [10, 3600],
  forgot_ip: [10, 3600],
  forgot_email: [3, 3600],
  verify_resend: [4, 3600],
  contact_ip: [6, 3600],
  apply_user: [12, 3600],
  payment_submit: [10, 3600],  // payment reports per student per hour
  cert_verify_ip: [60, 600],   // public certificate lookups per network address per 10 minutes
  relay: [600, 600],           // receipt relay calls per 10 minutes
  webhook_ip: [300, 600],
  admin_action: [600, 600],
};

async function hit(kind, key) {
  const [limit, windowSec] = LIMITS[kind];
  const row = await db.one(
    `insert into academy.rate_limits (bucket, window_start, hits)
     values ($1, date_bin(make_interval(secs => $2), now(), timestamptz '2000-01-01'), 1)
     on conflict (bucket, window_start) do update set hits = academy.rate_limits.hits + 1
     returning hits`,
    [`${kind}:${key}`, windowSec],
  );
  if (row.hits > limit) throw tooMany();
}

const cleanup = () => db.query(`delete from academy.rate_limits where window_start < now() - interval '1 day'`);

module.exports = { hit, cleanup, LIMITS };
