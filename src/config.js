const path = require('path');
const fs = require('fs');

const ROOT = path.join(__dirname, '..');
const DATA_DIR = process.env.DATA_DIR || path.join(ROOT, 'data');
const ATTACH_DIR = process.env.ATTACHMENTS_DIR || path.join(ROOT, 'attachments');
fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(ATTACH_DIR, { recursive: true });

module.exports = {
  port: parseInt(process.env.PORT || '3000', 10),
  sessionSecret: process.env.SESSION_SECRET || 'change-me-in-production',
  dbPath: process.env.DB_PATH || path.join(DATA_DIR, 'portal.db'),
  defaultAttachmentsDir: ATTACH_DIR,
  publicDir: path.join(__dirname, 'public'),
  uploadMaxBytes: 25 * 1024 * 1024, // 25 MB per file
  maxFilesPerUpload: 10,
  digestCron: process.env.DIGEST_CRON || '0 1 * * *', // 01:00 server time daily
  defaultAdmin: {
    email: process.env.ADMIN_EMAIL || 'admin@local',
    password: process.env.ADMIN_PASSWORD || 'admin123',
    name: process.env.ADMIN_NAME || 'System Administrator'
  }
};
