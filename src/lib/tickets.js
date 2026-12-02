const db = require('../db');

const STATUSES = ['Open', 'In Progress', 'Pending Customer', 'Resolved', 'Closed'];
const OPEN_STATUSES = ['Open', 'In Progress', 'Pending Customer'];

function parseFilters(q, opts = {}) {
  const f = {};
  if (opts.companyId) f.companyId = opts.companyId;
  else if (q.company) f.companyId = +q.company;
  if (q.project) f.projectId = +q.project;
  if (q.status && STATUSES.includes(q.status)) f.status = q.status;
  if (q.engineer) f.engineerId = +q.engineer;
  if (q.from) f.from = q.from;
  if (q.to) f.to = q.to;
  if (q.q) f.q = q.q.trim();
  return f;
}

// Projects a user may see. Staff: null (no restriction). Customer: projects of
// their company that either have no allocations yet (open to the whole company)
// or explicitly include this user.
function visibleProjectIds(user) {
  if (!user || user.role !== 'customer') return null;
  return db.prepare(`
    SELECT p.id FROM projects p
    WHERE p.company_id = ?
      AND ( NOT EXISTS (SELECT 1 FROM project_users pu WHERE pu.project_id = p.id)
            OR EXISTS (SELECT 1 FROM project_users pu WHERE pu.project_id = p.id AND pu.user_id = ?) )
    ORDER BY p.name`).all(user.company_id, user.id).map(p => p.id);
}

// Clickable-facet counts: counts per status | company | project. Honors every
// filter except the facet's own selection, so each chip row shows what the
// count would be if you clicked it.
function facetCounts(f = {}, field) {
  const where = [], params = {};
  if (f.companyId && field !== 'company') { where.push('t.company_id = @cid'); params.cid = f.companyId; }
  if (f.projectId && field !== 'project') { where.push('t.project_id = @pid'); params.pid = f.projectId; }
  if (f.projectIds) {
    if (!f.projectIds.length) where.push('1 = 0');
    else {
      const names = f.projectIds.map((_, i) => `@vp${i}`);
      f.projectIds.forEach((id, i) => { params['vp' + i] = id; });
      where.push(`t.project_id IN (${names.join(',')})`);
    }
  }
  if (f.status && field !== 'status') { where.push('t.status = @status'); params.status = f.status; }
  if (f.engineerId) { where.push('t.assignee_id = @eng'); params.eng = f.engineerId; }
  if (f.from) { where.push('date(t.issued_at) >= @from'); params.from = f.from; }
  if (f.to) { where.push('date(t.issued_at) <= @to'); params.to = f.to; }
  if (f.q) { where.push('(t.title LIKE @q OR t.ticket_no LIKE @q OR t.description LIKE @q)'); params.q = `%${f.q}%`; }
  const W = where.length ? 'WHERE ' + where.join(' AND ') : '';
  if (field === 'status') {
    const rows = db.prepare(`SELECT t.status label, COUNT(*) c FROM tickets t ${W} GROUP BY t.status`).all(params);
    const map = Object.fromEntries(rows.map(r => [r.label, r.c]));
    return STATUSES.map(s => ({ value: s, label: s, count: map[s] || 0 }));
  }
  if (field === 'company')
    return db.prepare(`SELECT t.company_id value, c.name label, COUNT(*) AS count FROM tickets t
      JOIN companies c ON c.id = t.company_id ${W}
      GROUP BY t.company_id, c.name ORDER BY c.name`).all(params);
  return db.prepare(`SELECT t.project_id value, p.name label, COUNT(*) AS count FROM tickets t
    JOIN projects p ON p.id = t.project_id ${W}
    GROUP BY t.project_id, p.name ORDER BY p.name`).all(params);
}

function queryTickets(f = {}) {
  const where = [], params = {};
  if (f.companyId) { where.push('t.company_id = @cid'); params.cid = f.companyId; }
  if (f.projectId) { where.push('t.project_id = @pid'); params.pid = f.projectId; }
  if (f.projectIds) {
    if (!f.projectIds.length) where.push('1 = 0');
    else {
      const names = f.projectIds.map((_, i) => `@vp${i}`);
      f.projectIds.forEach((id, i) => { params['vp' + i] = id; });
      where.push(`t.project_id IN (${names.join(',')})`);
    }
  }
  if (f.status) { where.push('t.status = @status'); params.status = f.status; }
  if (f.engineerId) { where.push('t.assignee_id = @eng'); params.eng = f.engineerId; }
  if (f.from) { where.push(`date(t.issued_at) >= @from`); params.from = f.from; }
  if (f.to) { where.push(`date(t.issued_at) <= @to`); params.to = f.to; }
  if (f.q) { where.push(`(t.title LIKE @q OR t.ticket_no LIKE @q OR t.description LIKE @q)`); params.q = `%${f.q}%`; }
  return db.prepare(`
    SELECT t.*, p.name AS project_name, c.name AS company_name, e.name AS engineer_name
    FROM tickets t
    JOIN projects p ON p.id = t.project_id
    JOIN companies c ON c.id = t.company_id
    LEFT JOIN users e ON e.id = t.assignee_id
    ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
    ORDER BY t.issued_at DESC`).all(params);
}

function getTicket(id) {
  return db.prepare(`
    SELECT t.*, p.name AS project_name, c.name AS company_name, e.name AS engineer_name, u.name AS creator_name
    FROM tickets t
    JOIN projects p ON p.id = t.project_id
    JOIN companies c ON c.id = t.company_id
    LEFT JOIN users e ON e.id = t.assignee_id
    LEFT JOIN users u ON u.id = t.created_by
    WHERE t.id = ?`).get(id);
}

function touchTicket(id) {
  db.prepare(`UPDATE tickets SET updated_at = datetime('now') WHERE id = ?`).run(id);
}

function logWork({ ticketId, authorId, action, workDone = '', internalNote = '', visibility = 'customer' }) {
  db.prepare(`INSERT INTO work_logs (ticket_id,author_id,action,work_done,internal_note,visibility)
              VALUES (?,?,?,?,?,?)`).run(ticketId, authorId, action, workDone, internalNote, visibility);
  touchTicket(ticketId);
}

function setStatus(ticketId, status, authorId) {
  db.prepare(`UPDATE tickets SET status=?, updated_at=datetime('now') WHERE id=?`).run(status, ticketId);
  logWork({ ticketId, authorId, action: 'Status Change', workDone: `Status changed to "${status}"`, visibility: 'customer' });
}

function setAssignee(ticketId, engineerId, authorId) {
  db.prepare(`UPDATE tickets SET assignee_id=?, updated_at=datetime('now') WHERE id=?`).run(engineerId || null, ticketId);
  const eng = engineerId ? db.prepare(`SELECT name FROM users WHERE id=?`).get(engineerId) : null;
  logWork({ ticketId, authorId, action: 'Assignment', workDone: eng ? `Assigned to ${eng.name}` : 'Assignee removed', visibility: 'customer' });
}

function createTicket({ projectId, companyId, userId, title, description, fieldValues = {}, files = [] }) {
  const project = db.prepare(`SELECT * FROM projects WHERE id=? AND company_id=?`).get(projectId, companyId);
  if (!project) throw Object.assign(new Error('Invalid project selection.'), { status: 400 });
  const required = db.prepare(`SELECT * FROM project_fields WHERE project_id=? AND required=1 ORDER BY sort_order, id`).all(projectId);
  for (const f of required) {
    if (!String(fieldValues[f.id] || '').trim())
      throw Object.assign(new Error(`Field "${f.label}" is required.`), { status: 400 });
  }
  const ticketNo = require('./helpers').nextTicketNo();
  const tx = db.transaction(() => {
    const { lastInsertRowid: ticketId } = db.prepare(`
      INSERT INTO tickets (ticket_no, project_id, company_id, created_by, title, description)
      VALUES (?,?,?,?,?,?)`).run(ticketNo, projectId, companyId, userId, title, description);
    const insV = db.prepare(`INSERT INTO ticket_field_values (ticket_id, field_id, value) VALUES (?,?,?)`);
    for (const [fid, val] of Object.entries(fieldValues)) {
      const f = db.prepare(`SELECT id FROM project_fields WHERE id=? AND project_id=?`).get(fid, projectId);
      if (f && String(val).trim()) insV.run(ticketId, fid, String(val));
    }
    require('./upload').persistAttachments(files, ticketId, userId);
    logWork({ ticketId, authorId: userId, action: 'Ticket Created', workDone: `Ticket ${ticketNo} created under project "${project.name}".`, visibility: 'customer' });
    return ticketId;
  });
  return tx();
}

function exportRows(tickets) {
  return [
    ['Ticket ID', 'Company', 'Project', 'Title', 'Status', 'Assigned Engineer', 'Issued', 'Last Updated'],
    ...tickets.map(t => [t.ticket_no, t.company_name, t.project_name, t.title, t.status, t.engineer_name || '', t.issued_at, t.updated_at])
  ];
}

module.exports = { STATUSES, OPEN_STATUSES, parseFilters, queryTickets, getTicket, touchTicket, logWork, setStatus, setAssignee, createTicket, exportRows, visibleProjectIds, facetCounts };
