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

// Filters: action prefix (e.g. "payment."), actor email/name, entity id, local date range.
const like = v => v.replace(/[\\%_]/g, m => `\\${m}`);
function where({ action = '', actor = '', entity = '', from = '', to = '' }) {
  const params = [], w = [];
  const add = (sql, v) => { params.push(v); w.push(sql.replace(/\?/g, `$${params.length}`)); };
  if (action) add('a.action like ?', `${like(action)}%`);
  if (actor) add('(u.email ilike ? or u.full_name ilike ?)', `%${like(actor)}%`);
  if (entity) add('a.entity_id = ?', entity);
  if (from) add(`a.created_at >= (?::date)::timestamp at time zone 'Africa/Addis_Ababa'`, from);
  if (to) add(`a.created_at < ((?::date + 1)::timestamp at time zone 'Africa/Addis_Ababa')`, to);
  return { params, sql: w.length ? `where ${w.join(' and ')}` : '' };
}
async function list({ page = 1, perPage = 50, ...filters } = {}) {
  const { params, sql } = where(filters);
  params.push(perPage + 1, (page - 1) * perPage);
  return db.many(
    `select a.*, u.full_name as actor_name, u.email as actor_email
       from academy.audit_log a left join academy.users u on u.id = a.actor_id ${sql}
      order by a.id desc limit $${params.length - 1} offset $${params.length}`, params);
}
async function exportRows(filters) {
  const { params, sql } = where(filters);
  return db.many(`select a.id, a.created_at, u.email as actor_email, a.action, a.entity_type, a.entity_id, a.detail
    from academy.audit_log a left join academy.users u on u.id = a.actor_id ${sql} order by a.id desc limit 50000`, params);
}

module.exports = { audit, list, exportRows };
