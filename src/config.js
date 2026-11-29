'use strict';
// All configuration comes from environment variables (see .env.example). Nothing secret is ever sent to a browser.

const env = process.env;
const isProd = env.NODE_ENV === 'production';
const isTest = env.NODE_ENV === 'test';
const bool = (v, dflt) => (v === undefined || v === '' ? dflt : /^(1|true|yes|on)$/i.test(v));
const int = (v, dflt, lo, hi) => { const n = Number(v); return v && Number.isInteger(n) && n >= lo && n <= hi ? n : dflt; };

const appSecret = env.APP_SECRET || '';
// Production refuses to start with a missing or unsafe setting. The error names the variable (never its value) so a
// deployment problem can be fixed without digging through logs.
if (isProd) {
  const problems = [];
  if (appSecret.length < 32) problems.push('APP_SECRET must be a random string of at least 32 characters.');
  if (!env.DATABASE_URL) problems.push('DATABASE_URL is not set.');
  else if (!/^postgres(ql)?:\/\//.test(env.DATABASE_URL)) problems.push('DATABASE_URL must start with postgresql://');
  else if (/\[|\]/.test(env.DATABASE_URL)) problems.push('DATABASE_URL still contains [ ] placeholder brackets.');
  if (env.DATABASE_SSL && !['verify', 'no-verify', 'off'].includes(env.DATABASE_SSL)) problems.push('DATABASE_SSL must be verify, no-verify or off.');
  if ((env.DATABASE_SSL || 'verify') === 'verify' && !env.DATABASE_CA) problems.push('DATABASE_SSL is "verify" (the default) but DATABASE_CA is empty: set DATABASE_SSL=no-verify, or paste the Supabase CA certificate into DATABASE_CA.');
  if (problems.length) {
    const err = new Error(`Configuration problem: ${problems.join(' ')}`);
    err.code = 'ACADEMY_CONFIG';
    throw err;
  }
}

const smtpUser = env.SMTP_USER || env.GMAIL_USER || '';
const smtpPass = env.SMTP_PASS || env.GMAIL_APP_PASSWORD || '';
const mailConfigured = Boolean(smtpUser && smtpPass);

module.exports = {
  isProd,
  isTest,
  isVercel: Boolean(env.VERCEL),
  port: int(env.PORT, 3000, 1, 65535),
  appUrl: (env.APP_URL || (env.VERCEL_PROJECT_PRODUCTION_URL ? `https://${env.VERCEL_PROJECT_PRODUCTION_URL}` : 'http://localhost:3000')).replace(/\/+$/, ''),
  appSecret: appSecret || 'development-only-secret-do-not-use-in-production',
  trustProxy: env.TRUST_PROXY ? Number(env.TRUST_PROXY) || 1 : (env.VERCEL ? 1 : 0),
  cronSecret: env.CRON_SECRET || '',
  db: {
    url: env.DATABASE_URL || '',
    ssl: env.DATABASE_SSL || (isProd ? 'verify' : 'off'), // verify | no-verify | off
    ca: env.DATABASE_CA ? env.DATABASE_CA.replace(/\\n/g, '\n') : '',
    poolMax: int(env.DB_POOL_MAX, env.VERCEL ? 3 : 10, 1, 50),
  },
  mail: {
    configured: mailConfigured,
    host: env.SMTP_HOST || 'smtp.gmail.com',
    port: int(env.SMTP_PORT, 465, 1, 65535),
    user: smtpUser,
    pass: smtpPass,
    from: env.MAIL_FROM || (smtpUser ? `Eagle Labs Academy <${smtpUser}>` : 'Eagle Labs Academy <no-reply@localhost>'),
    staffInbox: env.STAFF_INBOX || env.CONTACT_INBOX || '', // receives contact-form and new-application notices
  },
  // Students must verify their email before applying. Defaults to on whenever email can actually be sent.
  requireEmailVerification: bool(env.REQUIRE_EMAIL_VERIFICATION, mailConfigured),
  sessionDays: int(env.SESSION_DAYS, 7, 1, 60),
  contactEmail: env.PUBLIC_CONTACT_EMAIL || 'eaglelabs7575@gmail.com',
};
