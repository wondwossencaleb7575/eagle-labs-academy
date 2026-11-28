'use strict';
const db = require('../db');
const { ipHash } = require('../lib/crypto');

// Records a sensitive action. Never put passwords, tokens or other secrets in `detail`.
async function audit(q, req, action, entityType, entityId, detail) {
  await (q || db).query(
    `insert into academy.audit_log (actor_id, action, entity_type, entity_id, detail, ip_hash) values ($1, $2, $3, $4, $5, $6)`,
    [req?.user?.id || null, action, entityType || null, entityId ? String(entityId) : null, detail ? JSON.stringify(detail) : null, ipHash(req?.ip)],
  );
}

async function list({ page = 1, perPage = 50 } = {}) {
  return db.many(
    `select a.*, u.full_name as actor_name, u.email as actor_email
       from academy.audit_log a left join academy.users u on u.id = a.actor_id
      order by a.id desc limit $1 offset $2`,
    [perPage + 1, (page - 1) * perPage],
  );
}

module.exports = { audit, list };
