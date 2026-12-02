const express = require('express');
const db = require('../db');
const { requireStaff, flash } = require('../middleware/auth');
const { parseFilters, queryTickets, createTicket, exportRows, facetCounts } = require('../lib/tickets');
const { upload, cleanupFiles } = require('../lib/upload');
const { audit } = require('../lib/helpers');
const { ticketListPdf } = require('../lib/pdf');

const router = express.Router();
router.use(requireStaff);

const allCompanies = () => db.prepare(`SELECT * FROM companies ORDER BY name`).all();
const allEngineers = () => db.prepare(`SELECT id,name FROM users WHERE role='staff' AND active=1 ORDER BY name`).all();
const projectsFor = companyId => companyId
  ? db.prepare(`SELECT * FROM projects WHERE company_id=? ORDER BY name`).all(companyId)
  : db.prepare(`SELECT p.*, c.name AS company_name FROM projects p JOIN companies c ON c.id=p.company_id ORDER BY c.name, p.name`).all();
const fieldsFor = projectIds => projectIds.length
  ? db.prepare(`SELECT * FROM project_fields WHERE project_id IN (${projectIds.map(() => '?').join(',')}) ORDER BY sort_order, id`).all(...projectIds)
  : [];

function buildFilter(req) {
  return parseFilters(req.query);
}

router.get('/', (req, res) => {
  const f = buildFilter(req);
  const statusCounts = facetCounts(f, 'status');
  const companyCounts = facetCounts(f, 'company');
  const projectCounts = facetCounts(f, 'project');
  res.render('staff/dashboard', {
    filters: f,
    companies: allCompanies(),
    engineers: allEngineers(),
    projects: projectsFor(f.companyId),
    tickets: queryTickets(f),
    statusCounts,
    companyCounts,
    projectCounts,
    statusTotal: statusCounts.reduce((s, c) => s + c.count, 0),
    companyTotal: companyCounts.reduce((s, c) => s + c.count, 0),
    projectTotal: projectCounts.reduce((s, c) => s + c.count, 0)
  });
});

// ---- Log a ticket on behalf of a customer ----
router.get('/tickets/new', (req, res) => {
  const companies = allCompanies();
  const companyId = +req.query.company || null;
  const projects = projectsFor(companyId);
  res.render('staff/new-ticket', {
    companies, companyId,
    projects,
    fields: fieldsFor(projects.map(p => p.id))
  });
});

router.post('/tickets/new', upload.array('attachments'), (req, res) => {
  try {
    const companyId = +req.body.company_id;
    const project = db.prepare(`SELECT * FROM projects WHERE id=? AND company_id=?`).get(+req.body.project_id, companyId);
    if (!project) throw Object.assign(new Error('Select a valid company and project.'), { status: 400 });
    if (!String(req.body.title || '').trim()) throw Object.assign(new Error('Ticket title is required.'), { status: 400 });
    const fieldValues = {};
    for (const [k, v] of Object.entries(req.body)) if (k.startsWith('field_')) fieldValues[k.slice(6)] = v;
    const ticketId = createTicket({
      projectId: project.id, companyId, userId: res.locals.user.id,
      title: req.body.title.trim(), description: req.body.description || '', fieldValues, files: req.files
    });
    audit(res.locals.user.id, 'ticket.create.staff', `${req.body.title} on behalf of company #${companyId}`);
    flash(req, 'success', 'Ticket logged on behalf of the customer.');
    res.redirect('/tickets/' + ticketId);
  } catch (e) {
    cleanupFiles(req.files);
    flash(req, 'error', e.message || 'Could not create ticket.');
    res.redirect('/staff/tickets/new' + (req.body.company_id ? '?company=' + req.body.company_id : ''));
  }
});

// ---- Engineers may create projects for a company (same page as admin) ----
router.get('/projects/new', (req, res) => {
  res.render('admin/project-form', { project: null, companies: allCompanies(), formAction: '/staff/projects/new' });
});
router.post('/projects/new', (req, res) => {
  try {
    const { company_id, name = '', description = '' } = req.body;
    const company = db.prepare(`SELECT * FROM companies WHERE id=?`).get(+company_id);
    if (!company) throw new Error('Select a valid company.');
    if (!name.trim()) throw new Error('Project name is required.');
    const r = db.prepare(`INSERT INTO projects (company_id,name,description) VALUES (?,?,?)`)
      .run(company.id, name.trim(), description);
    audit(res.locals.user.id, 'project.create', `${name} for ${company.name}`);
    flash(req, 'success', `Project "${name}" created for ${company.name}.`);
    // admins go configure fields; engineers return to the board
    res.redirect(res.locals.user.is_admin ? '/admin/projects/' + r.lastInsertRowid + '/edit' : '/staff');
  } catch (e) {
    flash(req, 'error', e.message);
    res.redirect('/staff/projects/new');
  }
});

// ---- Exports ----
router.get('/export.csv', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const { toCSV } = require('../lib/helpers');
  const inline = req.query.inline === '1';
  res.setHeader('Content-Type', inline ? 'text/plain; charset=utf-8' : 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', inline ? 'inline; filename="tickets-all.csv"' : 'attachment; filename="tickets-all.csv"');
  res.send(toCSV(exportRows(queryTickets(buildFilter(req)))));
});
router.get('/export.pdf', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const buf = await ticketListPdf(queryTickets(buildFilter(req)), { title: 'All Support Tickets — Engineering View' });
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', req.query.inline === '1' ? 'inline; filename="tickets-all.pdf"' : 'attachment; filename="tickets-all.pdf"');
  res.send(buf);
});

module.exports = router;
