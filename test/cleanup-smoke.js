// Remove smoke-test data (anything tagged with the .smoke suffix) from the preview DB.
const db = require('../src/db');
const suffix = '.smoke%';
const tickets = db.prepare(`SELECT id FROM tickets WHERE title LIKE ?`).all(suffix);
const tIds = tickets.map(t => t.id);
if (tIds.length) {
  const ph = tIds.map(() => '?').join(',');
  db.prepare(`DELETE FROM attachments WHERE ticket_id IN (${ph})`).run(...tIds);
  db.prepare(`DELETE FROM ticket_field_values WHERE ticket_id IN (${ph})`).run(...tIds);
  db.prepare(`DELETE FROM work_logs WHERE ticket_id IN (${ph})`).run(...tIds);
  db.prepare(`DELETE FROM tickets WHERE id IN (${ph})`).run(...tIds);
}
const users = db.prepare(`SELECT id FROM users WHERE email LIKE ? OR upper(user_id) LIKE '%SMOKE%'`).all(`%${suffix}`);
for (const u of users) db.prepare(`DELETE FROM users WHERE id=?`).run(u.id);
const projects = db.prepare(`SELECT id FROM projects WHERE name LIKE ?`).all(suffix);
for (const p of projects) {
  db.prepare(`DELETE FROM project_fields WHERE project_id=?`).run(p.id);
  db.prepare(`DELETE FROM digest_emails WHERE project_id=?`).run(p.id);
  db.prepare(`DELETE FROM projects WHERE id=?`).run(p.id);
}
const companies = db.prepare(`SELECT id FROM companies WHERE name LIKE ?`).all(suffix);
for (const c of companies) db.prepare(`DELETE FROM companies WHERE id=?`).run(c.id);
db.prepare(`DELETE FROM audit_log WHERE event LIKE 'user.csv_import'`).run();
console.log(`cleaned: ${tIds.length} tickets, ${users.length} users, ${projects.length} projects, ${companies.length} companies`);
