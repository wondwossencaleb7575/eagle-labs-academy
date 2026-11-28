'use strict';
// Creates the first administrator, or gives an existing account the admin role.
//   ADMIN_EMAIL=you@example.com ADMIN_NAME="Your Name" ADMIN_PASSWORD='a long password' npm run create-admin
// If ADMIN_PASSWORD is not set, a strong random password is generated and printed once.
const db = require('../src/db');
const { hashPassword, randomToken } = require('../src/lib/crypto');
const { passwordProblem } = require('../src/lib/validate');

async function main() {
  const email = String(process.env.ADMIN_EMAIL || '').trim().toLowerCase();
  const name = String(process.env.ADMIN_NAME || 'Administrator').trim();
  let password = process.env.ADMIN_PASSWORD || '';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error('Set ADMIN_EMAIL to the administrator\'s real email address.');
  const generated = !password;
  if (generated) password = `${randomToken(12)}7a`;
  const problem = passwordProblem(password);
  if (problem) throw new Error(`ADMIN_PASSWORD is not acceptable (${problem}).`);

  await db.tx(async q => {
    let user = await q.one('select id from academy.users where email = $1', [email]);
    if (!user) {
      user = await q.one(
        `insert into academy.users (email, full_name, password_hash, email_verified_at) values ($1, $2, $3, now()) returning id`,
        [email, name, await hashPassword(password)]);
      console.log(`Created administrator ${email}`);
      if (generated) console.log(`Temporary password (shown once, change it after signing in): ${password}`);
    } else {
      console.log(`${email} already exists: granting the admin role (password unchanged).`);
    }
    await q.query(`insert into academy.user_roles (user_id, role) values ($1, 'admin') on conflict do nothing`, [user.id]);
    await q.query(`insert into academy.audit_log (actor_id, action, entity_type, entity_id) values (null, 'admin.bootstrap', 'user', $1)`, [user.id]);
  });
}

main().then(() => db.close()).catch(async err => { console.error(err.message); await db.close().catch(() => {}); process.exitCode = 1; });
