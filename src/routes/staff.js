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
    // both roles land on a configure page where they can add custom fields
    res.redirect(res.locals.user.is_admin ? '/admin/projects/' + r.lastInsertRowid + '/edit' : '/staff/projects/' + r.lastInsertRowid + '/edit');
  } catch (e) {
    flash(req, 'error', e.message);
    res.redirect('/staff/projects/new');
  }
});

// ---- Engineers may fully configure projects (same page and powers as admin) ----
const staffProject = id => db.prepare(`SELECT p.*, c.name AS company_name FROM projects p
  JOIN companies c ON c.id=p.company_id WHERE p.id=?`).get(+id);

router.get('/projects/:id/edit', (req, res) => {
  const project = staffProject(req.params.id);
  if (!project) return res.status(404).send('Project not found');
  const fields = db.prepare(`SELECT * FROM project_fields WHERE project_id=? ORDER BY sort_order, id`).all(project.id);
  const emails = db.prepare(`SELECT * FROM project_digest_emails WHERE project_id=? ORDER BY email`).all(project.id);
  const custUsers = db.prepare(`
    SELECT u.*, (SELECT 1 FROM project_users pu WHERE pu.project_id=? AND pu.user_id=u.id) AS allocated
    FROM users u WHERE u.role='customer' AND u.company_id=? ORDER BY u.name`).all(project.id, project.company_id);
  const staffUsers = db.prepare(`
    SELECT u.*, (SELECT 1 FROM project_users pu WHERE pu.project_id=? AND pu.user_id=u.id) AS allocated
    FROM users u WHERE u.role='staff' ORDER BY u.name`).all(project.id);
  res.render('admin/project-form', {
    project, fields, emails, custUsers, staffUsers,
    companies: allCompanies(),
    formBase: '/staff'
  });
});
router.post('/projects/:id', (req, res) => {
  const { company_id, name = '', description = '' } = req.body;
  try {
    db.prepare(`UPDATE projects SET company_id=?, name=?, description=? WHERE id=?`)
      .run(+company_id, name.trim(), description, +req.params.id);
    flash(req, 'success', 'Project updated.');
  } catch (e) { flash(req, 'error', e.message); }
  res.redirect('/staff/projects/' + req.params.id + '/edit');
});
router.post('/projects/:id/fields', (req, res) => {
  const { label = '', type = 'text', options = '', required } = req.body;
  const pid = +req.params.id;
  if (!staffProject(pid)) return res.status(404).send('Project not found');
  if (!label.trim()) { flash(req, 'error', 'Field label is required.'); return res.redirect('/staff/projects/' + pid + '/edit'); }
  const max = db.prepare(`SELECT COALESCE(MAX(sort_order),0) m FROM project_fields WHERE project_id=?`).get(pid).m;
  let opts = '[]';
  if (type === 'select') opts = JSON.stringify(options.split(/[\n,]/).map(s => s.trim()).filter(Boolean));
  db.prepare(`INSERT INTO project_fields (project_id,label,type,options,required,sort_order) VALUES (?,?,?,?,?,?)`)
    .run(pid, label.trim(), ['text', 'textarea', 'date', 'select'].includes(type) ? type : 'text',
      opts, required ? 1 : 0, max + 1);
  audit(res.locals.user.id, 'project.field_add', `project=${pid} label=${label.trim()}`);
  flash(req, 'success', 'Field added.');
  res.redirect('/staff/projects/' + pid + '/edit');
});
router.post('/fields/:id/update', (req, res) => {
  const f = db.prepare(`SELECT * FROM project_fields WHERE id=?`).get(+req.params.id);
  if (!f) return res.status(404).send('Field not found');
  const { label = f.label, type = f.type, options = '', required } = req.body;
  let opts = f.options;
  if (type === 'select') opts = JSON.stringify(options.split(/[\n,]/).map(s => s.trim()).filter(Boolean));
  db.prepare(`UPDATE project_fields SET label=?, type=?, options=?, required=? WHERE id=?`)
    .run(label.trim(), ['text', 'textarea', 'date', 'select'].includes(type) ? type : f.type, opts, required ? 1 : 0, f.id);
  flash(req, 'success', 'Field updated.');
  res.redirect('/staff/projects/' + f.project_id + '/edit');
});
router.post('/fields/:id/delete', (req, res) => {
  const f = db.prepare(`SELECT * FROM project_fields WHERE id=?`).get(+req.params.id);
  if (!f) return res.status(404).send('Field not found');
  try { db.prepare(`DELETE FROM project_fields WHERE id=?`).run(f.id); flash(req, 'success', 'Field deleted.'); }
  catch { flash(req, 'error', 'Field has stored ticket values; it cannot be deleted.'); }
  res.redirect('/staff/projects/' + f.project_id + '/edit');
});

// ---- Daily digest email list ----
router.post('/projects/:id/emails', (req, res) => {
  const pid = +req.params.id;
  if (!staffProject(pid)) return res.status(404).send('Project not found');
  const emails = (req.body.emails || '').split(/[\s,;]+/).map(s => s.trim()).filter(s => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(s));
  if (!emails.length) flash(req, 'error', 'No valid email addresses provided.');
  const ins = db.prepare(`INSERT OR IGNORE INTO project_digest_emails (project_id,email) VALUES (?,?)`);
  emails.forEach(e => ins.run(pid, e.toLowerCase()));
  if (emails.length) flash(req, 'success', `${emails.length} recipient(s) saved.`);
  res.redirect('/staff/projects/' + pid + '/edit');
});
router.post('/emails/:id/delete', (req, res) => {
  const e = db.prepare(`SELECT * FROM project_digest_emails WHERE id=?`).get(+req.params.id);
  if (!e) return res.status(404).send('Recipient not found');
  db.prepare(`DELETE FROM project_digest_emails WHERE id=?`).run(e.id);
  res.redirect('/staff/projects/' + e.project_id + '/edit');
});

// ---- Customer user allocation (same rules as admin) ----
// Empty selection = project open to the whole company.
router.post('/projects/:id/users', (req, res) => {
  const pid = +req.params.id;
  const project = db.prepare(`SELECT * FROM projects WHERE id=?`).get(pid);
  if (!project) return res.status(404).send('Project not found');
  const ids = [].concat(req.body.user_ids || []).map(Number).filter(n => n > 0);
  const valid = ids.length
    ? db.prepare(`SELECT id FROM users WHERE id IN (${ids.map(() => '?').join(',')}) AND role='customer' AND company_id=?`)
        .all(...ids, project.company_id).map(r => r.id)
    : [];
  db.transaction(() => {
    db.prepare(`DELETE FROM project_users WHERE project_id=? AND user_id IN (SELECT id FROM users WHERE role='customer')`).run(pid);
    const ins = db.prepare(`INSERT OR IGNORE INTO project_users (project_id, user_id) VALUES (?,?)`);
    valid.forEach(uid => ins.run(pid, uid));
  })();
  audit(res.locals.user.id, 'project.users_allocate', `project=${project.name} users=[${valid.join(',')}]`);
  flash(req, 'success', valid.length
    ? `Project allocated to ${valid.length} customer user(s). They will only see this project's tickets.`
    : 'Allocation cleared — the project is visible to all customer users of the company.');
  res.redirect('/staff/projects/' + pid + '/edit');
});

// ---- Internal team roster ----
router.post('/projects/:id/team', (req, res) => {
  const pid = +req.params.id;
  const project = db.prepare(`SELECT * FROM projects WHERE id=?`).get(pid);
  if (!project) return res.status(404).send('Project not found');
  const ids = [].concat(req.body.user_ids || []).map(Number).filter(n => n > 0);
  const valid = ids.length
    ? db.prepare(`SELECT id FROM users WHERE id IN (${ids.map(() => '?').join(',')}) AND role='staff'`)
        .all(...ids).map(r => r.id)
    : [];
  db.transaction(() => {
    db.prepare(`DELETE FROM project_users WHERE project_id=? AND user_id IN (SELECT id FROM users WHERE role='staff')`).run(pid);
    const ins = db.prepare(`INSERT OR IGNORE INTO project_users (project_id, user_id) VALUES (?,?)`);
    valid.forEach(uid => ins.run(pid, uid));
  })();
  audit(res.locals.user.id, 'project.team_allocate', `project=${project.name} staff=[${valid.join(',')}]`);
  flash(req, 'success', valid.length
    ? `Internal team set: ${valid.length} member(s) on this project.`
    : 'Internal team roster cleared.');
  res.redirect('/staff/projects/' + pid + '/edit');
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
