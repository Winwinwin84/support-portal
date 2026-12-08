// Remove smoke-test data (anything tagged with the .smoke suffix) from the preview DB.
const db = require('../src/db');

(async () => {
  try {
    const suffix = '.smoke%';
    const tickets = await db.all(`SELECT id FROM tickets WHERE title LIKE $1`, [`%.smoke%`]);
    const tIds = tickets.map(t => t.id);
    if (tIds.length) {
      const ph = tIds.map((_, i) => `$${i + 1}`).join(',');
      await db.run(`DELETE FROM attachments WHERE ticket_id IN (${ph})`, tIds);
      await db.run(`DELETE FROM ticket_field_values WHERE ticket_id IN (${ph})`, tIds);
      await db.run(`DELETE FROM work_logs WHERE ticket_id IN (${ph})`, tIds);
      await db.run(`DELETE FROM tickets WHERE id IN (${ph})`, tIds);
    }
    const users = await db.all(`SELECT id FROM users WHERE email LIKE $1 OR upper(user_id) LIKE '%SMOKE%'`, [`%${suffix}`]);
    for (const u of users) {
      // null out references before deleting (same as the admin delete route)
      await db.run(`UPDATE tickets SET created_by = NULL WHERE created_by = $1`, [u.id]);
      await db.run(`UPDATE tickets SET assignee_id = NULL WHERE assignee_id = $1`, [u.id]);
      await db.run(`UPDATE work_logs SET author_id = NULL WHERE author_id = $1`, [u.id]);
      await db.run(`UPDATE attachments SET uploaded_by = NULL WHERE uploaded_by = $1`, [u.id]);
      await db.run(`UPDATE audit_log SET user_id = NULL WHERE user_id = $1`, [u.id]);
      await db.run(`DELETE FROM users WHERE id = $1`, [u.id]);
    }
    const projects = await db.all(`SELECT id FROM projects WHERE name LIKE '%.smoke%'`);
    for (const p of projects) {
      const pTids = (await db.all(`SELECT id FROM tickets WHERE project_id = $1`, [p.id])).map(t => t.id);
      if (pTids.length) {
        const ph = pTids.map((_, i) => `$${i + 1}`).join(',');
        await db.run(`DELETE FROM attachments WHERE ticket_id IN (${ph})`, pTids);
        await db.run(`DELETE FROM ticket_field_values WHERE ticket_id IN (${ph})`, pTids);
        await db.run(`DELETE FROM work_logs WHERE ticket_id IN (${ph})`, pTids);
        await db.run(`DELETE FROM tickets WHERE id IN (${ph})`, pTids);
        tIds.push(...pTids);
      }
      await db.run(`DELETE FROM project_fields WHERE project_id = $1`, [p.id]);
      await db.run(`DELETE FROM project_digest_emails WHERE project_id = $1`, [p.id]);
      await db.run(`DELETE FROM projects WHERE id = $1`, [p.id]);
    }
    const companies = await db.all(`SELECT id FROM companies WHERE name LIKE '%.smoke%'`);
    for (const c of companies) await db.run(`DELETE FROM companies WHERE id = $1`, [c.id]);
    await db.run(`DELETE FROM audit_log WHERE event LIKE 'user.csv_import'`);
    console.log(`cleaned: ${tIds.length} tickets, ${users.length} users, ${projects.length} projects, ${companies.length} companies`);
  } finally {
    await db.end();
  }
})();
