const express = require('express');
const db = require('../db');
const { requireCustomer, flash, asyncHandler } = require('../middleware/auth');
const { parseFilters, queryTickets, createTicket, exportRows, STATUSES, visibleProjectIds } = require('../lib/tickets');
const { upload, cleanupFiles } = require('../lib/upload');
const { audit, toCSV } = require('../lib/helpers');
const { ticketListPdf } = require('../lib/pdf');

const router = express.Router();
router.use(requireCustomer);

// Tenant-scoped project list for the logged-in customer: their company's
// projects, further limited to the ones their user is allocated to
// (projects with no allocations remain visible to the whole company).
async function myProjects(user) {
  const ids = await visibleProjectIds(user);
  if (!ids.length) return [];
  const ph = ids.map((_, i) => `$${i + 1}`).join(',');
  return db.all(`SELECT * FROM projects WHERE id IN (${ph}) ORDER BY name`, ids);
}
async function projectFields(projectIds) {
  if (!projectIds.length) return [];
  const ph = projectIds.map((_, i) => `$${i + 1}`).join(',');
  return db.all(`SELECT * FROM project_fields WHERE project_id IN (${ph}) ORDER BY sort_order, id`, projectIds);
}
async function buildFilter(req, user) {
  const f = parseFilters(req.query, { companyId: user.company_id });
  f.projectIds = await visibleProjectIds(user);
  // hard tenant guard: never allow a foreign or unallocated project filter
  if (f.projectId && !f.projectIds.includes(f.projectId)) f.projectId = null;
  return f;
}

// Per-status counts for the indicator chips; honors every filter except status itself.
async function statusCounts(f) {
  const params = [];
  const push = (v) => { params.push(v); return `$${params.length}`; };
  const where = [`t.company_id = ${push(f.companyId)}`];

  if (f.projectId) where.push(`t.project_id = ${push(f.projectId)}`);
  if (f.projectIds) {
    if (!f.projectIds.length) where.push('1 = 0');
    else {
      const ph = f.projectIds.map(id => push(id));
      where.push(`t.project_id IN (${ph.join(',')})`);
    }
  }
  if (f.from) where.push(`t.issued_at::date >= ${push(f.from)}::date`);
  if (f.to) where.push(`t.issued_at::date <= ${push(f.to)}::date`);
  if (f.q) {
    const p = push(`%${f.q}%`);
    where.push(`(t.title ILIKE ${p} OR t.ticket_no ILIKE ${p} OR t.description ILIKE ${p})`);
  }
  const rows = await db.all(`SELECT status, COUNT(*)::int AS c FROM tickets t WHERE ${where.join(' AND ')} GROUP BY status`, params);
  const map = Object.fromEntries(rows.map(r => [r.status, r.c]));
  return STATUSES.map(s => ({ status: s, count: map[s] || 0 }));
}

// ---- Customer dashboard: overall tiles, per-project breakdown, recent activity ----
// Scoped to the projects this user can see (company + allocation), so counts
// are always per-project relevant rather than a blended company total.
async function dashboardData(user) {
  const ids = await visibleProjectIds(user);
  const empty = { tiles: { open: 0, inProgress: 0, pending: 0, resolved30: 0 }, projects: [], recent: [] };
  if (!ids.length) return empty;
  const ph = ids.map((_, i) => `$${i + 2}`).join(','); // $1 = company in every query
  const params = [user.company_id, ...ids];
  const scope = `t.company_id = $1 AND t.project_id IN (${ph})`;
  const [byStatus, projRows, recent, resolved30] = await Promise.all([
    db.all(`SELECT status, COUNT(*)::int c FROM tickets t WHERE ${scope} GROUP BY status`, params),
    db.all(`
      SELECT p.id, p.name, t.status, COUNT(t.id)::int AS c, MAX(t.updated_at) AS last_updated
      FROM projects p
      LEFT JOIN tickets t ON t.project_id = p.id AND t.company_id = $1
      WHERE p.id IN (${ph})
      GROUP BY p.id, p.name, t.status
      ORDER BY p.name`, params),
    db.all(`SELECT t.id, t.ticket_no, t.title, t.status, t.updated_at, p.name AS project_name
      FROM tickets t JOIN projects p ON p.id = t.project_id
      WHERE ${scope}
      ORDER BY t.updated_at DESC LIMIT 5`, params),
    db.all(`SELECT COUNT(*)::int c FROM tickets t
      WHERE ${scope} AND t.status IN ('Resolved','Closed')
        AND t.updated_at >= NOW() - INTERVAL '30 days'`, params)
  ]);
  const sm = Object.fromEntries(byStatus.map(r => [r.status, r.c]));
  const cards = new Map();
  for (const r of projRows) {
    let c = cards.get(r.id);
    if (!c) { c = { id: r.id, name: r.name, counts: {}, total: 0, active: 0, lastUpdated: null }; cards.set(r.id, c); }
    if (r.status) {
      c.counts[r.status] = r.c;
      c.total += r.c;
      if (r.status !== 'Resolved' && r.status !== 'Closed') c.active += r.c;
    }
    if (r.last_updated && (!c.lastUpdated || r.last_updated > c.lastUpdated)) c.lastUpdated = r.last_updated;
  }
  return {
    tiles: {
      open: sm['Open'] || 0,
      inProgress: sm['In Progress'] || 0,
      pending: sm['Pending Customer'] || 0,
      resolved30: resolved30[0] ? resolved30[0].c : 0
    },
    projects: [...cards.values()],
    recent
  };
}

router.get('/', asyncHandler(async (req, res) => {
  const f = await buildFilter(req, res.locals.user);
  const [counts, projects, tickets] = await Promise.all([
    statusCounts(f),
    myProjects(res.locals.user),
    queryTickets(f)
  ]);
  res.render('portal/dashboard', {
    filters: f,
    projects,
    tickets,
    statusCounts: counts,
    totalCount: counts.reduce((s, c) => s + c.count, 0)
  });
}));

// Standalone Overview dashboard (kept off the ticket list so the table page stays compact).
router.get('/overview', asyncHandler(async (req, res) => {
  const dash = await dashboardData(res.locals.user);
  res.render('portal/overview', { dash });
}));

router.get('/new', asyncHandler(async (req, res) => {
  const projects = await myProjects(res.locals.user);
  const fields = await projectFields(projects.map(p => p.id));
  res.render('portal/new-ticket', { projects, fields });
}));

router.post('/new', upload.array('attachments'), asyncHandler(async (req, res) => {
  const user = res.locals.user;
  try {
    const { title = '', description = '' } = req.body;
    if (!title.trim()) throw Object.assign(new Error('Ticket title is required.'), { status: 400 });
    const fieldValues = {};
    for (const [k, v] of Object.entries(req.body)) {
      if (k.startsWith('field_')) fieldValues[k.slice(6)] = v;
    }
    const allowedIds = await visibleProjectIds(user);
    if (!allowedIds.includes(+req.body.project_id))
      throw Object.assign(new Error('You are not allocated to that project.'), { status: 403 });
    const ticketId = await createTicket({
      projectId: +req.body.project_id, companyId: user.company_id, userId: user.id,
      title: title.trim(), description, fieldValues, files: req.files
    });
    await audit(user.id, 'ticket.create', `${req.body.title} (company=${user.company_name})`);
    flash(req, 'success', 'Ticket submitted successfully.');
    res.redirect('/tickets/' + ticketId);
  } catch (e) {
    cleanupFiles(req.files);
    flash(req, 'error', e.message || 'Could not create ticket.');
    res.redirect('/portal/new');
  }
}));

async function exportRowsFor(req, user) {
  return queryTickets(await buildFilter(req, user));
}

router.get('/export.csv', asyncHandler(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const inline = req.query.inline === '1';
  res.setHeader('Content-Type', inline ? 'text/plain; charset=utf-8' : 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', inline ? 'inline; filename="tickets.csv"' : 'attachment; filename="tickets.csv"');
  res.send(toCSV(exportRows(await exportRowsFor(req, res.locals.user))));
}));

router.get('/export.pdf', asyncHandler(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const rows = await exportRowsFor(req, res.locals.user);
  const buf = await ticketListPdf(rows, { title: 'Support Tickets — ' + res.locals.user.company_name });
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', req.query.inline === '1' ? 'inline; filename="tickets.pdf"' : 'attachment; filename="tickets.pdf"');
  res.send(buf);
}));

module.exports = router;
