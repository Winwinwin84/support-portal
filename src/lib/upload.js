const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const multer = require('multer');
const config = require('../config');
const db = require('../db');
const { attachmentsDir } = require('./helpers');

// Multer storage that writes into the configured NAS/attachment root at request time.
const storage = multer.diskStorage({
  destination(req, file, cb) {
    const dir = attachmentsDir();
    fs.mkdirSync(dir, { recursive: true });
    cb(null, dir);
  },
  filename(req, file, cb) {
    const safe = file.originalname.replace(/[^\w.\- ]+/g, '_').slice(0, 80);
    cb(null, `${Date.now()}-${crypto.randomBytes(6).toString('hex')}-${safe}`);
  }
});

const upload = multer({
  storage,
  limits: { fileSize: config.uploadMaxBytes, files: config.maxFilesPerUpload }
});

// Persist attachment rows and return list; deletes oversized/failed files.
function persistAttachments(files, ticketId, userId) {
  const out = [];
  const ins = db.prepare(`INSERT INTO attachments (ticket_id,uploaded_by,filename,stored_name,mime,size) VALUES (?,?,?,?,?,?)`);
  for (const f of files || []) {
    const row = ins.run(ticketId, userId, f.originalname, f.filename, f.mimetype, f.size);
    out.push({ id: row.lastInsertRowid, filename: f.originalname, mime: f.mimetype, size: f.size });
  }
  return out;
}

function cleanupFiles(files) {
  for (const f of files || []) {
    try { fs.unlinkSync(f.path); } catch { /* ignore */ }
  }
}

function attachmentPath(storedName) {
  // Guard against path traversal
  const base = attachmentsDir();
  const full = path.join(base, path.basename(storedName));
  return full.startsWith(path.resolve(base)) ? full : null;
}

module.exports = { upload, persistAttachments, cleanupFiles, attachmentPath };
