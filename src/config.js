const path = require('path');
const fs = require('fs');

const ROOT = path.join(__dirname, '..');
const ATTACH_DIR = process.env.ATTACHMENTS_DIR || path.join(ROOT, 'attachments');
fs.mkdirSync(ATTACH_DIR, { recursive: true });

function parseSslMode(mode) {
  const m = String(mode || 'prefer').toLowerCase();
  if (m === 'require') return { rejectUnauthorized: false };
  if (m === 'verify-ca' || m === 'verify-full') return true;
  return false;
}

module.exports = {
  port: parseInt(process.env.PORT || '3000', 10),
  sessionSecret: process.env.SESSION_SECRET || 'change-me-in-production',
  ssoSecret: process.env.SSO_SHARED_SECRET || '',
  hubUrl: process.env.SSO_HUB_URL || '',
  trackerUrl: (process.env.TRACKER_URL || 'http://bitmapvision.theworkpc.com:8628').replace(/\/+$/, ''),
  db: process.env.DATABASE_URL
    ? {
        connectionString: process.env.DATABASE_URL,
        ssl: parseSslMode(process.env.DB_SSLMODE)
      }
    : {
        host: process.env.DB_HOST || '127.0.0.1',
        port: parseInt(process.env.DB_PORT || '5432', 10),
        database: process.env.DB_DATABASE || 'support_portal',
        user: process.env.DB_USERNAME || 'postgres',
        password: process.env.DB_PASSWORD || '',
        ssl: parseSslMode(process.env.DB_SSLMODE)
      },
  defaultAttachmentsDir: ATTACH_DIR,
  publicDir: path.join(__dirname, 'public'),
  uploadMaxBytes: 25 * 1024 * 1024, // 25 MB per file
  maxFilesPerUpload: 10,
  digestCron: process.env.DIGEST_CRON || '0 1 * * *', // 01:00 server time daily
  timeZone: process.env.TZ || 'Asia/Kuala_Lumpur',     // display timezone for dates/times (DB stores UTC)
  defaultAdmin: {
    email: process.env.ADMIN_EMAIL || 'admin@local',
    password: process.env.ADMIN_PASSWORD || 'admin123',
    name: process.env.ADMIN_NAME || 'System Administrator'
  }
};
