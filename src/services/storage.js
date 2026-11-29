'use strict';
// Private file storage. Files are never publicly reachable: every download goes through the application, which checks
// permissions first and then either streams the file (local driver) or redirects to a signed link valid for 60 seconds
// (Supabase Storage driver).
//
//   STORAGE_DRIVER=supabase  needs SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY (server only) and a PRIVATE bucket
//   STORAGE_DRIVER=local     files under STORAGE_DIR (development and tests; not for Vercel, whose disk is temporary)
//   (unset)                  supabase when configured, local in development, disabled in production
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('../config');

const env = process.env;
const driverName = env.STORAGE_DRIVER || (env.SUPABASE_URL && env.SUPABASE_SERVICE_ROLE_KEY ? 'supabase' : (config.isProd ? 'none' : 'local'));
const BUCKET = env.STORAGE_BUCKET || 'academy-private';
const LOCAL_DIR = path.resolve(env.STORAGE_DIR || path.join(__dirname, '..', '..', 'storage'));
// Vercel functions accept request bodies up to 4.5 MB, so uploads default to 4 MB there.
const MAX_UPLOAD_MB = Math.min(50, Math.max(1, Number(env.MAX_UPLOAD_MB) || (config.isVercel ? 4 : 20)));

const enabled = () => driverName === 'local' || driverName === 'supabase';

function newKey(scope, fileName) {
  const d = new Date();
  return `${scope}/${d.getUTCFullYear()}/${String(d.getUTCMonth() + 1).padStart(2, '0')}/${crypto.randomUUID()}/${encodeURIComponent(fileName).replace(/%20/g, '_').slice(0, 160)}`;
}

// ---------------------------------------------------------------- local driver
const local = {
  async put(key, buf) {
    const file = path.join(LOCAL_DIR, key);
    if (!file.startsWith(LOCAL_DIR + path.sep)) throw new Error('bad storage key');
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    await fs.promises.writeFile(file, buf, { flag: 'wx' });
  },
  async send(res, key, { mime, name, inline }) {
    const file = path.join(LOCAL_DIR, key);
    if (!file.startsWith(LOCAL_DIR + path.sep) || !fs.existsSync(file)) return res.status(404).end();
    sendHeaders(res, mime, name, inline);
    fs.createReadStream(file).pipe(res);
  },
};

// ---------------------------------------------------------------- Supabase Storage driver (REST API)
const sbHeaders = extra => ({ Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`, apikey: env.SUPABASE_SERVICE_ROLE_KEY, ...extra });
const sbBase = () => `${String(env.SUPABASE_URL).replace(/\/+$/, '')}/storage/v1`;
const supabase = {
  async put(key, buf, mime) {
    const r = await fetch(`${sbBase()}/object/${BUCKET}/${key}`, {
      method: 'POST', headers: sbHeaders({ 'content-type': mime.split(';')[0], 'x-upsert': 'false', 'cache-control': 'private, max-age=0' }), body: buf,
    });
    if (!r.ok) throw new Error(`storage upload failed (${r.status})`);
  },
  async send(res, key, { name, inline }) {
    const r = await fetch(`${sbBase()}/object/sign/${BUCKET}/${key}`, {
      method: 'POST', headers: sbHeaders({ 'content-type': 'application/json' }), body: JSON.stringify({ expiresIn: 60 }),
    });
    if (!r.ok) return res.status(502).end();
    const { signedURL } = await r.json();
    const url = `${sbBase()}${signedURL}${inline ? '' : `&download=${encodeURIComponent(name)}`}`;
    res.set('Cache-Control', 'no-store').redirect(302, url);
  },
};

function sendHeaders(res, mime, name, inline) {
  res.set({
    'Content-Type': mime,
    'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(name)}`,
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
    // A file is never allowed to run scripts, even if a browser decided to render it.
    'Content-Security-Policy': "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'; sandbox",
  });
}

const drivers = { local, supabase };

async function put(scope, fileName, buf, mime) {
  if (!enabled()) throw new Error('storage disabled');
  const key = newKey(scope, fileName);
  await drivers[driverName].put(key, buf, mime);
  return { bucket: driverName === 'supabase' ? BUCKET : 'local', key };
}

const send = (res, key, meta) => drivers[driverName].send(res, key, meta);

module.exports = { put, send, enabled, MAX_UPLOAD_MB, driverName: () => driverName, LOCAL_DIR };
