const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const config = require('./config');

const db = new Database(config.dbPath);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');
db.exec(fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8'));

// Export before requiring helpers (helpers requires db — avoids circular import)
module.exports = db;

const { hashPassword } = require('./lib/helpers');

// ---- Seed default admin (only when no admin exists) ----
const adminCount = db.prepare(`SELECT COUNT(*) c FROM users WHERE role='staff' AND is_admin=1`).get().c;
if (adminCount === 0) {
  const a = config.defaultAdmin;
  db.prepare(`INSERT INTO users (user_id,email,password_hash,name,role,is_admin)
              VALUES (?,?,?,?, 'staff', 1)`)
    .run('ADM-0001', a.email.toLowerCase(), hashPassword(a.password), a.name);
  console.log(`[seed] Created default admin: ${a.email} / ${a.password}  (change immediately!)`);
}

// ---- Seed default settings ----
const setDefault = db.prepare(`INSERT OR IGNORE INTO settings (key,value) VALUES (?,?)`);
setDefault.run('company_name', 'Industrial Automation Co.');
setDefault.run('attachments_dir', config.defaultAttachmentsDir);
setDefault.run('smtp_host', process.env.SMTP_HOST || '');
setDefault.run('smtp_port', process.env.SMTP_PORT || '587');
setDefault.run('smtp_secure', '0');
setDefault.run('smtp_user', process.env.SMTP_USER || '');
setDefault.run('smtp_pass', process.env.SMTP_PASS || '');
setDefault.run('smtp_from', process.env.SMTP_FROM || 'support@localhost');
setDefault.run('logo_path', '');
