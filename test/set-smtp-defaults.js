// One-off: apply default SMTP settings to the live DB
const db = require('../src/db');
const s = db.prepare(`INSERT INTO settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`);
s.run('smtp_host', 'mail.bitmap.com.my');
s.run('smtp_port', '587');
s.run('smtp_secure', '0');
s.run('smtp_user', 'support@bitmap.com.my');
s.run('smtp_pass', 'Port213!');
s.run('smtp_from', 'support@bitmap.com.my');
console.log(db.prepare(`SELECT key, CASE WHEN key='smtp_pass' THEN '***' ELSE value END v FROM settings WHERE key LIKE 'smtp%'`).all());
