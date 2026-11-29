'use strict';
// Parses multipart/form-data (forms with files) into req.body and req.files, with hard limits.
// Files are held in memory (they are small: MAX_UPLOAD_MB each) and validated by content before storage.
const Busboy = require('busboy');
const { AppError } = require('./errors');
const { MAX_UPLOAD_MB } = require('../services/storage');

function multipart({ maxFiles = 10 } = {}) {
  return (req, res, next) => {
    if (!/^multipart\/form-data/i.test(req.headers['content-type'] || '')) { req.files = []; return next(); }
    let bb;
    try {
      bb = Busboy({ headers: req.headers, limits: { files: maxFiles, fileSize: MAX_UPLOAD_MB * 1024 * 1024, fields: 300, fieldSize: 200 * 1024, parts: 400 } });
    } catch { return next(new AppError(400, 'errors.bad_request')); }
    const body = {}, files = [];
    let failed = null;
    bb.on('field', (name, value) => {
      if (name in body) body[name] = [].concat(body[name], value); else body[name] = value;
    });
    bb.on('file', (name, stream, info) => {
      const chunks = [];
      let size = 0;
      stream.on('data', c => { size += c.length; chunks.push(c); });
      stream.on('limit', () => { failed = failed || new AppError(413, 'uploads.too_big', { mb: MAX_UPLOAD_MB }); });
      stream.on('end', () => { if (info.filename && size > 0) files.push({ field: name, filename: info.filename, size, buffer: Buffer.concat(chunks) }); });
    });
    bb.on('filesLimit', () => { failed = failed || new AppError(413, 'uploads.too_many'); });
    bb.on('error', () => { failed = failed || new AppError(400, 'errors.bad_request'); });
    bb.on('close', () => {
      req.body = body;
      req.files = files;
      next(failed || undefined);
    });
    req.pipe(bb);
  };
}

module.exports = { multipart };
