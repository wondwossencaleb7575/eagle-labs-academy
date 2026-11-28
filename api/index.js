'use strict';
// Vercel serverless entry point: every request that is not a static file in /public is handled by the Express app.
const { createApp } = require('../src/app');

module.exports = createApp();
