// One-off: apply default SMTP settings to the live DB
const db = require('../src/db');

(async () => {
  try {
    const pairs = [
      ['smtp_host', 'mail.bitmap.com.my'],
      ['smtp_port', '587'],
      ['smtp_secure', '0'],
      ['smtp_user', 'support@bitmap.com.my'],
      ['smtp_pass', 'Port213!'],
      ['smtp_from', 'support@bitmap.com.my']
    ];
    for (const [k, v] of pairs) {
      await db.run(
        `INSERT INTO settings (key, value) VALUES ($1, $2)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
        [k, v]
      );
    }
    console.log(await db.all(`SELECT key, CASE WHEN key = 'smtp_pass' THEN '***' ELSE value END AS v FROM settings WHERE key LIKE 'smtp%'`));
  } finally {
    await db.end();
  }
})();
