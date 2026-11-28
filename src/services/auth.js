'use strict';
const db = require('../db');
const config = require('../config');
const { hashPassword, verifyPassword, dummyHash, randomToken, sha256 } = require('../lib/crypto');
const { conflict } = require('../lib/errors');

const SESSION_MS = () => config.sessionDays * 24 * 3600 * 1000;
const TOKEN_TTL = { verify_email: 48 * 3600, reset_password: 3600 };

async function registerStudent({ fullName, email, phone, password, locale }) {
  const passwordHash = await hashPassword(password);
  try {
    return await db.tx(async q => {
      const user = await q.one(
        `insert into academy.users (email, full_name, phone, password_hash, locale) values ($1, $2, $3, $4, $5)
         returning id, email, full_name, locale`,
        [email, fullName, phone, passwordHash, locale],
      );
      // Registration can only ever create a student. Other roles are granted by an administrator.
      await q.query(`insert into academy.user_roles (user_id, role) values ($1, 'student')`, [user.id]);
      await q.query(`insert into academy.student_profiles (user_id) values ($1)`, [user.id]);
      return user;
    });
  } catch (err) {
    if (err.code === '23505') throw conflict('auth.email_taken');
    throw err;
  }
}

// Returns { user } on success, { error } otherwise. Takes the same time whether or not the email exists.
async function authenticate(email, password) {
  const user = await db.one(`select id, email, password_hash, status from academy.users where email = $1`, [email]);
  const ok = await verifyPassword(password, user ? user.password_hash : await dummyHash());
  if (!user || !ok) return { error: 'auth.invalid_credentials' };
  if (user.status !== 'active') return { error: 'auth.suspended' };
  return { user };
}

async function createSession(userId) {
  const token = randomToken(32);
  await db.query(
    `insert into academy.sessions (token_hash, user_id, expires_at) values ($1, $2, now() + make_interval(secs => $3))`,
    [sha256(token), userId, SESSION_MS() / 1000],
  );
  await db.query(`update academy.users set last_login_at = now() where id = $1`, [userId]);
  return token;
}

async function sessionUser(token) {
  if (!token || token.length > 100) return null;
  const row = await db.one(
    `select u.id, u.email, u.full_name, u.phone, u.status, u.locale, u.email_verified_at, s.last_seen_at,
            coalesce(array_agg(r.role order by r.role) filter (where r.role is not null), '{}') as roles
       from academy.sessions s
       join academy.users u on u.id = s.user_id
       left join academy.user_roles r on r.user_id = u.id
      where s.token_hash = $1 and s.expires_at > now()
      group by u.id, s.last_seen_at`,
    [sha256(token)],
  );
  if (!row || row.status !== 'active') return null;
  // Record activity at most every 10 minutes, so ordinary page views do not write to the database.
  if (Date.now() - new Date(row.last_seen_at).getTime() > 600000) {
    await db.query(`update academy.sessions set last_seen_at = now() where token_hash = $1`, [sha256(token)]);
  }
  delete row.last_seen_at;
  return row;
}

const destroySession = token => token && db.query(`delete from academy.sessions where token_hash = $1`, [sha256(token)]);
const destroyAllSessions = (userId, q = db) => q.query(`delete from academy.sessions where user_id = $1`, [userId]);

async function issueToken(userId, purpose) {
  const token = randomToken(32);
  await db.tx(async q => {
    // Only the newest link of each kind works.
    await q.query(`delete from academy.auth_tokens where user_id = $1 and purpose = $2`, [userId, purpose]);
    await q.query(
      `insert into academy.auth_tokens (user_id, purpose, token_hash, expires_at) values ($1, $2, $3, now() + make_interval(secs => $4))`,
      [userId, purpose, sha256(token), TOKEN_TTL[purpose]],
    );
  });
  return token;
}

// Marks a token used and returns its user id, or null if it is unknown, used or expired. Single use, even under races.
async function consumeToken(token, purpose, q = db) {
  if (!token || token.length > 100) return null;
  const row = await q.one(
    `update academy.auth_tokens set used_at = now()
      where token_hash = $1 and purpose = $2 and used_at is null and expires_at > now()
      returning user_id`,
    [sha256(token), purpose],
  );
  return row ? row.user_id : null;
}

async function peekToken(token, purpose) {
  if (!token || token.length > 100) return false;
  return Boolean(await db.one(
    `select 1 from academy.auth_tokens where token_hash = $1 and purpose = $2 and used_at is null and expires_at > now()`,
    [sha256(token), purpose],
  ));
}

async function verifyEmail(token) {
  const userId = await consumeToken(token, 'verify_email');
  if (!userId) return null;
  await db.query(`update academy.users set email_verified_at = coalesce(email_verified_at, now()) where id = $1`, [userId]);
  return userId;
}

async function resetPassword(token, newPassword) {
  const hash = await hashPassword(newPassword);
  return db.tx(async q => {
    const userId = await consumeToken(token, 'reset_password', q);
    if (!userId) return null;
    // A reset link proves control of the mailbox, so it also verifies the email address.
    await q.query(`update academy.users set password_hash = $2, email_verified_at = coalesce(email_verified_at, now()) where id = $1`, [userId, hash]);
    await destroyAllSessions(userId, q); // sign out everywhere: whoever knew the old password is locked out
    return userId;
  });
}

async function changePassword(userId, currentPassword, newPassword, keepToken) {
  const row = await db.one(`select password_hash from academy.users where id = $1`, [userId]);
  if (!row || !(await verifyPassword(currentPassword, row.password_hash))) return false;
  const hash = await hashPassword(newPassword);
  await db.tx(async q => {
    await q.query(`update academy.users set password_hash = $2 where id = $1`, [userId, hash]);
    await q.query(`delete from academy.sessions where user_id = $1 and token_hash <> $2`, [userId, sha256(keepToken || '')]);
  });
  return true;
}

async function cleanup() {
  await db.query(`delete from academy.sessions where expires_at < now()`);
  await db.query(`delete from academy.auth_tokens where expires_at < now() - interval '1 day' or used_at < now() - interval '1 day'`);
}

module.exports = {
  registerStudent, authenticate, createSession, sessionUser, destroySession, destroyAllSessions,
  issueToken, consumeToken, peekToken, verifyEmail, resetPassword, changePassword, cleanup,
};
