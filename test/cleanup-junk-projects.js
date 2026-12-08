// Remove leftover smoke-test projects (and their tickets/fields/digest emails).
const db = require('../src/db');

(async () => {
  try {
    const junk = await db.all(`SELECT id, name FROM projects WHERE lower(name) LIKE '%smoke%'`);
    for (const p of junk) {
      const tids = (await db.all(`SELECT id FROM tickets WHERE project_id = $1`, [p.id])).map(t => t.id);
      if (tids.length) {
        const ph = tids.map((_, i) => `$${i + 1}`).join(',');
        await db.run(`DELETE FROM attachments WHERE ticket_id IN (${ph})`, tids);
        await db.run(`DELETE FROM ticket_field_values WHERE ticket_id IN (${ph})`, tids);
        await db.run(`DELETE FROM work_logs WHERE ticket_id IN (${ph})`, tids);
        await db.run(`DELETE FROM tickets WHERE id IN (${ph})`, tids);
      }
      await db.run(`DELETE FROM project_fields WHERE project_id = $1`, [p.id]);
      await db.run(`DELETE FROM project_digest_emails WHERE project_id = $1`, [p.id]);
      await db.run(`DELETE FROM projects WHERE id = $1`, [p.id]);
    }
    console.log(`Removed ${junk.length} junk projects. Remaining:`);
    console.log(await db.all(`SELECT p.id, p.name, c.name AS company FROM projects p JOIN companies c ON c.id = p.company_id ORDER BY p.id`));
  } finally {
    await db.end();
  }
})();
