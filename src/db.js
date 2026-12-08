const fs = require('fs');
const path = require('path');
const { Pool, Client } = require('pg');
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

async function ensureDatabaseExists() {
  let dbName = config.db.database;
  let adminCfg;
  if (config.db.connectionString) {
    const u = new URL(config.db.connectionString);
    dbName = decodeURIComponent(u.pathname.replace(/^\//, ''));
    u.pathname = '/postgres';
    adminCfg = { connectionString: u.toString(), ssl: config.db.ssl };
  } else {
    adminCfg = { ...config.db, database: 'postgres' };
  }
  if (!dbName) return;

  const client = new Client(adminCfg);
  await client.connect();
  try {
    const exists = await client.query(`SELECT 1 FROM pg_database WHERE datname = $1`, [dbName]);
    if (!exists.rowCount) {
      const safeName = dbName.replace(/"/g, '""');
      await client.query(`CREATE DATABASE "${safeName}"`);
      console.log(`[db] Created database "${dbName}"`);
    }
  } finally {
    await client.end();
  }
}

async function initDb() {
  const schemaSql = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
  try {
    await pool.query(schemaSql);
  } catch (err) {
    if (err && err.code === '3D000') {
      await ensureDatabaseExists();
      await pool.query(schemaSql);
    } else {
      throw err;
    }
  }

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
