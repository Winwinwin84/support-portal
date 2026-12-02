// Remove leftover smoke-test projects (and their tickets/fields/digest emails).
const db = require('../src/db');
const junk = db.prepare(`SELECT id, name FROM projects WHERE lower(name) LIKE '%smoke%'`).all();
for (const p of junk) {
  const tids = db.prepare(`SELECT id FROM tickets WHERE project_id=?`).all(p.id).map(t => t.id);
  if (tids.length) {
    const ph = tids.map(() => '?').join(',');
    db.prepare(`DELETE FROM attachments WHERE ticket_id IN (${ph})`).run(...tids);
    db.prepare(`DELETE FROM ticket_field_values WHERE ticket_id IN (${ph})`).run(...tids);
    db.prepare(`DELETE FROM work_logs WHERE ticket_id IN (${ph})`).run(...tids);
    db.prepare(`DELETE FROM tickets WHERE id IN (${ph})`).run(...tids);
  }
  db.prepare(`DELETE FROM project_fields WHERE project_id=?`).run(p.id);
  db.prepare(`DELETE FROM project_digest_emails WHERE project_id=?`).run(p.id);
  db.prepare(`DELETE FROM projects WHERE id=?`).run(p.id);
}
console.log(`Removed ${junk.length} junk projects. Remaining:`);
console.log(db.prepare(`SELECT p.id, p.name, c.name AS company FROM projects p JOIN companies c ON c.id=p.company_id ORDER BY p.id`).all());
