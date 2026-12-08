const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');
const config = require('./config');

const pool = new Pool(config.db);

function wrapExecutor(executor) {
  return {
    query: (text, params = []) => executor.query(text, params),
    get: async (text, params = []) => {
      const res = await executor.query(text, params);
      return res.rows[0] || null;
    },
    all: async (text, params = []) => {
      const res = await executor.query(text, params);
      return res.rows;
    },
    run: (text, params = []) => executor.query(text, params)
  };
}

const db = {
  ...wrapExecutor(pool),
  pool,
  transaction: async (fn) => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(wrapExecutor(client));
      await client.query('COMMIT');
      return result;
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch { /* ignore rollback error */ }
      throw err;
    } finally {
      client.release();
    }
  },
  end: () => pool.end()
};

async function initDb() {
  const schemaSql = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
  await pool.query(schemaSql);

  const { hashPassword } = require('./lib/helpers');

  // Seed default admin (only when no admin exists)
  const adminRow = await db.get(`SELECT COUNT(*)::int AS c FROM users WHERE role='staff' AND is_admin=1`);
  if (adminRow.c === 0) {
    const a = config.defaultAdmin;
    await db.run(
      `INSERT INTO users (user_id, email, password_hash, name, role, is_admin)
       VALUES ($1, $2, $3, $4, 'staff', 1)`,
      ['ADM-0001', a.email.toLowerCase(), hashPassword(a.password), a.name]
    );
    console.log(`[seed] Created default admin: ${a.email} / ${a.password}  (change immediately!)`);
  }

  // Seed default settings
  const defaults = [
    ['company_name', 'Industrial Automation Co.'],
    ['attachments_dir', config.defaultAttachmentsDir],
    ['smtp_host', process.env.SMTP_HOST || 'mail.bitmap.com.my'],
    ['smtp_port', process.env.SMTP_PORT || '587'],
    ['smtp_secure', process.env.SMTP_SECURE || '0'],
    ['smtp_user', process.env.SMTP_USER || 'support@bitmap.com.my'],
    ['smtp_pass', process.env.SMTP_PASS || 'Port213!'],
    ['smtp_from', process.env.SMTP_FROM || 'support@bitmap.com.my'],
    ['logo_path', '']
  ];
  for (const [k, v] of defaults) {
    await db.run(`INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING`, [k, v]);
  }
}

db.initDb = initDb;
module.exports = db;
