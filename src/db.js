const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const config = require('./config');

const db = new Database(config.dbPath);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');
db.exec(fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8'));

// ---- Migration: make users.email optional (older schema had NOT NULL) ----
const emailCol = db.prepare(`SELECT "notnull" AS nn FROM pragma_table_info('users') WHERE name='email'`).get();
if (emailCol && emailCol.nn === 1) {
  db.pragma('foreign_keys = OFF'); // must be set outside a transaction
  db.transaction(() => {
    db.exec(`
      CREATE TABLE users_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id TEXT NOT NULL UNIQUE,
        email TEXT UNIQUE,
        password_hash TEXT NOT NULL,
        name TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('customer','staff')),
        is_admin INTEGER NOT NULL DEFAULT 0,
        company_id INTEGER REFERENCES companies(id),
        active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      INSERT INTO users_new SELECT * FROM users;
      DROP TABLE users;
      ALTER TABLE users_new RENAME TO users;
    `);
    const bad = db.prepare(`SELECT * FROM pragma_foreign_key_check()`).all();
    if (bad.length) throw new Error(`foreign_key_check failed: ${JSON.stringify(bad)}`);
  })();
  db.pragma('foreign_keys = ON');
  console.log('[migrate] users.email is now optional');
}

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
setDefault.run('smtp_host', process.env.SMTP_HOST || 'mail.bitmap.com.my');
setDefault.run('smtp_port', process.env.SMTP_PORT || '587');
setDefault.run('smtp_secure', process.env.SMTP_SECURE || '0');
setDefault.run('smtp_user', process.env.SMTP_USER || 'support@bitmap.com.my');
setDefault.run('smtp_pass', process.env.SMTP_PASS || 'Port213!');
setDefault.run('smtp_from', process.env.SMTP_FROM || 'support@bitmap.com.my');
setDefault.run('logo_path', '');
