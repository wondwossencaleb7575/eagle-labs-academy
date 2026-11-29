'use strict';
// Vercel serverless entry point: every request that is not a static file in /public is handled by the Express app.
// If the app cannot start because of a configuration problem, every request answers 500 with the names of the settings
// to fix (never their values), instead of Vercel's generic "FUNCTION_INVOCATION_FAILED".
let handler;
try {
  const { createApp } = require('../src/app');
  handler = createApp();
} catch (err) {
  console.error(JSON.stringify({ level: 'error', msg: 'startup failed', err: err.message, code: err.code || null }));
  const message = err.code === 'ACADEMY_CONFIG' ? err.message : 'The application could not start. See the function logs in Vercel.';
  handler = (req, res) => {
    res.statusCode = 500;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.end(`Eagle Labs Academy is not configured correctly.\n\n${message}\n\nFix it in Vercel > Settings > Environment Variables, then redeploy.\n`);
  };
}
module.exports = handler;
