const express = require('express');
const db = require('../db');
const { requireCustomer, requireLogin, flash } = require('../middleware/auth');
const { parseFilters, queryTickets, createTicket, exportRows, STATUSES, visibleProjectIds } = require('../lib/tickets');
const { upload, cleanupFiles } = require('../lib/upload');
const { audit } = require('../lib/helpers');
const { ticketListPdf } = require('../lib/pdf');

const router = express.Router();
router.use(requireCustomer);

// Tenant-scoped project list for the logged-in customer: their company's
// projects, further limited to the ones their user is allocated to
// (projects with no allocations remain visible to the whole company).
function myProjects(user) {
  const ids = visibleProjectIds(user);
  if (!ids.length) return [];
  return db.prepare(`SELECT * FROM projects WHERE id IN (${ids.map(() => '?').join(',')}) ORDER BY name`).all(...ids);
}
function projectFields(projectIds) {
  if (!projectIds.length) return [];
  return db.prepare(`SELECT * FROM project_fields WHERE project_id IN (${projectIds.map(() => '?').join(',')})
                     ORDER BY sort_order, id`).all(...projectIds);
}
function buildFilter(req, user) {
  const f = parseFilters(req.query, { companyId: user.company_id });
  f.projectIds = visibleProjectIds(user);
  // hard tenant guard: never allow a foreign or unallocated project filter
  if (f.projectId && !f.projectIds.includes(f.projectId)) f.projectId = null;
  return f;
}

// Per-status counts for the indicator chips; honors every filter except status itself.
function statusCounts(f) {
  const where = ['t.company_id = @cid'];
  const params = { cid: f.companyId };
  if (f.projectId) { where.push('t.project_id = @pid'); params.pid = f.projectId; }
  if (f.projectIds) {
    if (!f.projectIds.length) where.push('1 = 0');
    else {
      const names = f.projectIds.map((_, i) => `@vp${i}`);
      f.projectIds.forEach((id, i) => { params['vp' + i] = id; });
      where.push(`t.project_id IN (${names.join(',')})`);
    }
  }
  if (f.from) { where.push('date(t.issued_at) >= @from'); params.from = f.from; }
  if (f.to) { where.push('date(t.issued_at) <= @to'); params.to = f.to; }
  if (f.q) { where.push('(t.title LIKE @q OR t.ticket_no LIKE @q OR t.description LIKE @q)'); params.q = `%${f.q}%`; }
  const rows = db.prepare(`SELECT status, COUNT(*) c FROM tickets t WHERE ${where.join(' AND ')} GROUP BY status`).all(params);
  const map = Object.fromEntries(rows.map(r => [r.status, r.c]));
  return STATUSES.map(s => ({ status: s, count: map[s] || 0 }));
}

router.get('/', (req, res) => {
  const f = buildFilter(req, res.locals.user);
  const counts = statusCounts(f);
  res.render('portal/dashboard', {
    filters: f,
    projects: myProjects(res.locals.user),
    tickets: queryTickets(f),
    statusCounts: counts,
    totalCount: counts.reduce((s, c) => s + c.count, 0)
  });
});

router.get('/new', (req, res) => {
  const projects = myProjects(res.locals.user);
  const fields = projectFields(projects.map(p => p.id));
  res.render('portal/new-ticket', { projects, fields });
});

router.post('/new', upload.array('attachments'), (req, res) => {
  const user = res.locals.user;
  try {
    const { title = '', description = '' } = req.body;
    if (!title.trim()) throw Object.assign(new Error('Ticket title is required.'), { status: 400 });
    const fieldValues = {};
    for (const [k, v] of Object.entries(req.body)) {
      if (k.startsWith('field_')) fieldValues[k.slice(6)] = v;
    }
    if (!visibleProjectIds(user).includes(+req.body.project_id))
      throw Object.assign(new Error('You are not allocated to that project.'), { status: 403 });
    const ticketId = createTicket({
      projectId: +req.body.project_id, companyId: user.company_id, userId: user.id,
      title: title.trim(), description, fieldValues, files: req.files
    });
    audit(user.id, 'ticket.create', `${req.body.title} (company=${user.company_name})`);
    flash(req, 'success', 'Ticket submitted successfully.');
    res.redirect('/tickets/' + ticketId);
  } catch (e) {
    cleanupFiles(req.files);
    flash(req, 'error', e.message || 'Could not create ticket.');
    res.redirect('/portal/new');
  }
});

function exportRowsFor(req, user) {
  return queryTickets(buildFilter(req, user));
}

router.get('/export.csv', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const { toCSV } = require('../lib/helpers');
  const inline = req.query.inline === '1';
  res.setHeader('Content-Type', inline ? 'text/plain; charset=utf-8' : 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', inline ? 'inline; filename="tickets.csv"' : 'attachment; filename="tickets.csv"');
  res.send(toCSV(exportRows(exportRowsFor(req, res.locals.user))));
});

router.get('/export.pdf', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const buf = await ticketListPdf(exportRowsFor(req, res.locals.user), { title: 'Support Tickets — ' + res.locals.user.company_name });
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', req.query.inline === '1' ? 'inline; filename="tickets.pdf"' : 'attachment; filename="tickets.pdf"');
  res.send(buf);
});

module.exports = router;
