'use strict';
// Local / traditional Node entry point. On Vercel, api/index.js is used instead.
const config = require('./src/config');
const { createApp } = require('./src/app');
const db = require('./src/db');

const app = createApp();
const server = app.listen(config.port, () => console.log(`Eagle Labs Academy running on http://localhost:${server.address().port}`));

const stop = signal => {
  console.log(`${signal} received, shutting down`);
  server.close(async () => { await db.close().catch(() => {}); process.exit(0); });
  setTimeout(() => process.exit(1), 10000).unref();
};
process.on('SIGTERM', () => stop('SIGTERM'));
process.on('SIGINT', () => stop('SIGINT'));
