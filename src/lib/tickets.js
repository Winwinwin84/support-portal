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
  // Only ISO dates reach Postgres; anything else would abort the query with a 500.
  if (q.from && /^\d{4}-\d{2}-\d{2}$/.test(q.from)) f.from = q.from;
  if (q.to && /^\d{4}-\d{2}-\d{2}$/.test(q.to)) f.to = q.to;
  if (q.q) f.q = q.q.trim();
  return f;
}

// Projects a user may see. Staff: null (no restriction). Customer: projects of
// their company that either have no allocations yet (open to the whole company)
// or explicitly include this user.
async function visibleProjectIds(user) {
  if (!user || user.role !== 'customer') return null;
  const rows = await db.all(
    `SELECT p.id FROM projects p
     WHERE p.company_id = $1
       AND ( NOT EXISTS (SELECT 1 FROM project_users pu WHERE pu.project_id = p.id)
             OR EXISTS (SELECT 1 FROM project_users pu WHERE pu.project_id = p.id AND pu.user_id = $2) )
     ORDER BY p.name`,
    [user.company_id, user.id]
  );
  return rows.map(p => p.id);
}

function buildFilterClause(f = {}, omitField = null) {
  const where = [];
  const params = [];
  const push = (val) => { params.push(val); return `$${params.length}`; };

  if (f.companyId && omitField !== 'company') where.push(`t.company_id = ${push(f.companyId)}`);
  if (f.projectId && omitField !== 'project') where.push(`t.project_id = ${push(f.projectId)}`);
  if (f.projectIds) {
    if (!f.projectIds.length) where.push('1 = 0');
    else {
      const ph = f.projectIds.map(id => push(id));
      where.push(`t.project_id IN (${ph.join(',')})`);
    }
  }
  if (f.status && omitField !== 'status') where.push(`t.status = ${push(f.status)}`);
  if (f.engineerId) where.push(`t.assignee_id = ${push(f.engineerId)}`);
  if (f.from) where.push(`t.issued_at::date >= ${push(f.from)}::date`);
  if (f.to) where.push(`t.issued_at::date <= ${push(f.to)}::date`);
  if (f.q) {
    const p = push(`%${f.q}%`);
    where.push(`(t.title ILIKE ${p} OR t.ticket_no ILIKE ${p} OR t.description ILIKE ${p})`);
  }
  return {
    W: where.length ? 'WHERE ' + where.join(' AND ') : '',
    params
  };
}

// Clickable-facet counts: counts per status | company | project. Honors every
// filter except the facet's own selection, so each chip row shows what the
// count would be if you clicked it.
async function facetCounts(f = {}, field) {
  const { W, params } = buildFilterClause(f, field);
  if (field === 'status') {
    const rows = await db.all(`SELECT t.status AS label, COUNT(*)::int AS c FROM tickets t ${W} GROUP BY t.status`, params);
    const map = Object.fromEntries(rows.map(r => [r.label, r.c]));
    return STATUSES.map(s => ({ value: s, label: s, count: map[s] || 0 }));
  }
  if (field === 'company') {
    return db.all(
      `SELECT t.company_id AS value, c.name AS label, COUNT(*)::int AS count FROM tickets t
       JOIN companies c ON c.id = t.company_id ${W}
       GROUP BY t.company_id, c.name ORDER BY c.name`,
      params
    );
  }
  return db.all(
    `SELECT t.project_id AS value, p.name AS label, COUNT(*)::int AS count FROM tickets t
     JOIN projects p ON p.id = t.project_id ${W}
     GROUP BY t.project_id, p.name ORDER BY p.name`,
    params
  );
}

async function queryTickets(f = {}) {
  const { W, params } = buildFilterClause(f);
  return db.all(
    `SELECT t.*, p.name AS project_name, c.name AS company_name, e.name AS engineer_name
     FROM tickets t
     JOIN projects p ON p.id = t.project_id
     JOIN companies c ON c.id = t.company_id
     LEFT JOIN users e ON e.id = t.assignee_id
     ${W}
     ORDER BY t.issued_at DESC`,
    params
  );
}

async function getTicket(id) {
  return db.get(
    `SELECT t.*, p.name AS project_name, c.name AS company_name, e.name AS engineer_name, u.name AS creator_name
     FROM tickets t
     JOIN projects p ON p.id = t.project_id
     JOIN companies c ON c.id = t.company_id
     LEFT JOIN users e ON e.id = t.assignee_id
     LEFT JOIN users u ON u.id = t.created_by
     WHERE t.id = $1`,
    [id]
  );
}

async function touchTicket(id, executor = db) {
  await executor.run(`UPDATE tickets SET updated_at = NOW() WHERE id = $1`, [id]);
}

async function logWork({ ticketId, authorId, action, workDone = '', internalNote = '', visibility = 'customer' }, executor = db) {
  await executor.run(
    `INSERT INTO work_logs (ticket_id, author_id, action, work_done, internal_note, visibility)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [ticketId, authorId, action, workDone, internalNote, visibility]
  );
  await touchTicket(ticketId, executor);
}

async function setStatus(ticketId, status, authorId) {
  await db.run(`UPDATE tickets SET status = $1, updated_at = NOW() WHERE id = $2`, [status, ticketId]);
  await logWork({ ticketId, authorId, action: 'Status Change', workDone: `Status changed to "${status}"`, visibility: 'customer' });
}

async function setAssignee(ticketId, engineerId, authorId) {
  await db.run(`UPDATE tickets SET assignee_id = $1, updated_at = NOW() WHERE id = $2`, [engineerId || null, ticketId]);
  const eng = engineerId ? await db.get(`SELECT name FROM users WHERE id = $1`, [engineerId]) : null;
  await logWork({ ticketId, authorId, action: 'Assignment', workDone: eng ? `Assigned to ${eng.name}` : 'Assignee removed', visibility: 'customer' });
}

async function createTicket({ projectId, companyId, userId, title, description, fieldValues = {}, files = [] }) {
  const project = await db.get(`SELECT * FROM projects WHERE id = $1 AND company_id = $2`, [projectId, companyId]);
  if (!project) throw Object.assign(new Error('Invalid project selection.'), { status: 400 });
  const required = await db.all(`SELECT * FROM project_fields WHERE project_id = $1 AND required = 1 ORDER BY sort_order, id`, [projectId]);
  for (const f of required) {
    if (!String(fieldValues[f.id] || '').trim())
      throw Object.assign(new Error(`Field "${f.label}" is required.`), { status: 400 });
  }
  const ticketNo = await require('./helpers').nextTicketNo();
  return db.transaction(async (tx) => {
    const inserted = await tx.get(
      `INSERT INTO tickets (ticket_no, project_id, company_id, created_by, title, description)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [ticketNo, projectId, companyId, userId, title, description]
    );
    const ticketId = inserted.id;
    for (const [fid, val] of Object.entries(fieldValues)) {
      const f = await tx.get(`SELECT id FROM project_fields WHERE id = $1 AND project_id = $2`, [fid, projectId]);
      if (f && String(val).trim()) {
        await tx.run(
          `INSERT INTO ticket_field_values (ticket_id, field_id, value) VALUES ($1, $2, $3)`,
          [ticketId, fid, String(val)]
        );
      }
    }
    await require('./upload').persistAttachments(files, ticketId, userId, tx);
    await logWork(
      { ticketId, authorId: userId, action: 'Ticket Created', workDone: `Ticket ${ticketNo} created under project "${project.name}".`, visibility: 'customer' },
      tx
    );
    return ticketId;
  });
}

function exportRows(tickets) {
  const { fmtIsoDate } = require('./helpers');
  return [
    ['Ticket ID', 'Company', 'Project', 'Title', 'Status', 'Assigned Engineer', 'Issued', 'Last Updated'],
    ...tickets.map(t => [
      t.ticket_no, t.company_name, t.project_name, t.title, t.status, t.engineer_name || '',
      t.issued_at instanceof Date ? t.issued_at.toISOString() : (t.issued_at || ''),
      t.updated_at instanceof Date ? t.updated_at.toISOString() : (t.updated_at || '')
    ])
  ];
}

module.exports = { STATUSES, OPEN_STATUSES, parseFilters, queryTickets, getTicket, touchTicket, logWork, setStatus, setAssignee, createTicket, exportRows, visibleProjectIds, facetCounts };
