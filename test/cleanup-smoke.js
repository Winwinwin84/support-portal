// Remove smoke-test data (anything tagged with the .smoke suffix) from the preview DB.
const db = require('../src/db');
const suffix = '.smoke%';
const tickets = db.prepare(`SELECT id FROM tickets WHERE title LIKE ?`).all(`%.smoke%`);
const tIds = tickets.map(t => t.id);
if (tIds.length) {
  const ph = tIds.map(() => '?').join(',');
  db.prepare(`DELETE FROM attachments WHERE ticket_id IN (${ph})`).run(...tIds);
  db.prepare(`DELETE FROM ticket_field_values WHERE ticket_id IN (${ph})`).run(...tIds);
  db.prepare(`DELETE FROM work_logs WHERE ticket_id IN (${ph})`).run(...tIds);
  db.prepare(`DELETE FROM tickets WHERE id IN (${ph})`).run(...tIds);
}
const users = db.prepare(`SELECT id FROM users WHERE email LIKE ? OR upper(user_id) LIKE '%SMOKE%'`).all(`%${suffix}`);
for (const u of users) {
  // null out references before deleting (same as the admin delete route)
  db.prepare(`UPDATE tickets SET created_by=NULL WHERE created_by=?`).run(u.id);
  db.prepare(`UPDATE tickets SET assignee_id=NULL WHERE assignee_id=?`).run(u.id);
  db.prepare(`UPDATE work_logs SET author_id=NULL WHERE author_id=?`).run(u.id);
  db.prepare(`UPDATE attachments SET uploaded_by=NULL WHERE uploaded_by=?`).run(u.id);
  db.prepare(`UPDATE audit_log SET user_id=NULL WHERE user_id=?`).run(u.id);
  db.prepare(`DELETE FROM users WHERE id=?`).run(u.id);
}
const projects = db.prepare(`SELECT id FROM projects WHERE name LIKE '%.smoke%'`).all();
for (const p of projects) {
  const pTids = db.prepare(`SELECT id FROM tickets WHERE project_id=?`).all(p.id).map(t => t.id);
  if (pTids.length) {
    const ph = pTids.map(() => '?').join(',');
    db.prepare(`DELETE FROM attachments WHERE ticket_id IN (${ph})`).run(...pTids);
    db.prepare(`DELETE FROM ticket_field_values WHERE ticket_id IN (${ph})`).run(...pTids);
    db.prepare(`DELETE FROM work_logs WHERE ticket_id IN (${ph})`).run(...pTids);
    db.prepare(`DELETE FROM tickets WHERE id IN (${ph})`).run(...pTids);
    tIds.push(...pTids);
  }
  db.prepare(`DELETE FROM project_fields WHERE project_id=?`).run(p.id);
  db.prepare(`DELETE FROM project_digest_emails WHERE project_id=?`).run(p.id);
  db.prepare(`DELETE FROM projects WHERE id=?`).run(p.id);
}
const companies = db.prepare(`SELECT id FROM companies WHERE name LIKE '%.smoke%'`).all();
for (const c of companies) db.prepare(`DELETE FROM companies WHERE id=?`).run(c.id);
db.prepare(`DELETE FROM audit_log WHERE event LIKE 'user.csv_import'`).run();
console.log(`cleaned: ${tIds.length} tickets, ${users.length} users, ${projects.length} projects, ${companies.length} companies`);
