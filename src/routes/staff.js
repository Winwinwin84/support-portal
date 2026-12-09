const express = require('express');
const db = require('../db');
const { requireStaff, flash, asyncHandler } = require('../middleware/auth');
const { parseFilters, queryTickets, createTicket, exportRows, facetCounts } = require('../lib/tickets');
const { upload, cleanupFiles } = require('../lib/upload');
const { audit, toCSV } = require('../lib/helpers');
const { ticketListPdf } = require('../lib/pdf');
const { createTrackerTask, getTrackerTaskStatus } = require('../lib/tracker');

const router = express.Router();
router.use(requireStaff);

const allCompanies = () => db.all(`SELECT * FROM companies ORDER BY name`);
const allEngineers = () => db.all(`SELECT id, name FROM users WHERE role = 'staff' AND active = 1 ORDER BY name`);
const projectsFor = companyId => companyId
  ? db.all(`SELECT * FROM projects WHERE company_id = $1 ORDER BY name`, [companyId])
  : db.all(`SELECT p.*, c.name AS company_name FROM projects p JOIN companies c ON c.id = p.company_id ORDER BY c.name, p.name`);
const fieldsFor = projectIds => {
  if (!projectIds.length) return Promise.resolve([]);
  const ph = projectIds.map((_, i) => `$${i + 1}`).join(',');
  return db.all(`SELECT * FROM project_fields WHERE project_id IN (${ph}) ORDER BY sort_order, id`, projectIds);
};

function buildFilter(req) {
  return parseFilters(req.query);
}

// Raise a delivery task in the project tracker from this ticket.
router.post('/tickets/:id/tracker-task', asyncHandler(async (req, res) => {
  const tid = parseInt(req.params.id, 10);
  const t = await db.get('SELECT * FROM tickets WHERE id = $1', [tid]);
  if (!t) return res.status(404).render('error', { message: 'Ticket not found.' });
  const u = res.locals.user;
  try {
    const r = await createTrackerTask({ ticket: t, user: u });
    await db.run(
      `INSERT INTO work_logs (ticket_id, author_id, action, work_done, internal_note, visibility)
       VALUES ($1, $2, 'Tracker Task', $3, '', 'internal')`,
      [t.id, u.id, r.existing
        ? `Tracker task already existed for ${t.ticket_no}.`
        : `Created tracker task in the linked delivery plan (task ${r.task_id}).`]
    );
    await audit(u.id, 'tracker_task_created', `${t.ticket_no} -> ${r.task_id}`);
    flash(req, 'success', r.existing
      ? 'A tracker task already exists for this ticket.'
      : 'Tracker task created in the linked plan.');
  } catch (e) {
    flash(req, 'error', 'Could not create tracker task: ' + (e.message || 'tracker unreachable'));
  }
  res.redirect('/tickets/' + t.id);
}));

// JSON: does a tracker task already exist for this ticket? (proxy, keeps the
// internal token server-side). Fails soft so the ticket page never breaks.
router.get('/tickets/:id/tracker-task-status', asyncHandler(async (req, res) => {
  const tid = parseInt(req.params.id, 10);
  const t = await db.get('SELECT * FROM tickets WHERE id = $1', [tid]);
  if (!t) return res.status(404).json({ exists: false });
  try {
    res.json(await getTrackerTaskStatus({ ticket: t }));
  } catch (e) {
    res.json({ exists: false, error: e.message || 'tracker unreachable' });
  }
}));

router.get('/', asyncHandler(async (req, res) => {
  const f = buildFilter(req);
  const [statusCounts, companyCounts, projectCounts, companies, engineers, projects, tickets] = await Promise.all([
    facetCounts(f, 'status'),
    facetCounts(f, 'company'),
    facetCounts(f, 'project'),
    allCompanies(),
    allEngineers(),
    projectsFor(f.companyId),
    queryTickets(f)
  ]);
  res.render('staff/dashboard', {
    filters: f,
    companies,
    engineers,
    projects,
    tickets,
    statusCounts,
    companyCounts,
    projectCounts,
    statusTotal: statusCounts.reduce((s, c) => s + c.count, 0),
    companyTotal: companyCounts.reduce((s, c) => s + c.count, 0),
    projectTotal: projectCounts.reduce((s, c) => s + c.count, 0)
  });
}));

// ---- Log a ticket on behalf of a customer ----
router.get('/tickets/new', asyncHandler(async (req, res) => {
  const companies = await allCompanies();
  const companyId = +req.query.company || null;
  const projects = await projectsFor(companyId);
  const fields = await fieldsFor(projects.map(p => p.id));
  res.render('staff/new-ticket', { companies, companyId, projects, fields });
}));

router.post('/tickets/new', upload.array('attachments'), asyncHandler(async (req, res) => {
  try {
    const companyId = +req.body.company_id;
    const project = await db.get(`SELECT * FROM projects WHERE id = $1 AND company_id = $2`, [+req.body.project_id, companyId]);
    if (!project) throw Object.assign(new Error('Select a valid company and project.'), { status: 400 });
    if (!String(req.body.title || '').trim()) throw Object.assign(new Error('Ticket title is required.'), { status: 400 });
    const fieldValues = {};
    for (const [k, v] of Object.entries(req.body)) if (k.startsWith('field_')) fieldValues[k.slice(6)] = v;
    const ticketId = await createTicket({
      projectId: project.id, companyId, userId: res.locals.user.id,
      title: req.body.title.trim(), description: req.body.description || '', fieldValues, files: req.files
    });
    await audit(res.locals.user.id, 'ticket.create.staff', `${req.body.title} on behalf of company #${companyId}`);
    flash(req, 'success', 'Ticket logged on behalf of the customer.');
    res.redirect('/tickets/' + ticketId);
  } catch (e) {
    cleanupFiles(req.files);
    flash(req, 'error', e.message || 'Could not create ticket.');
    res.redirect('/staff/tickets/new' + (req.body.company_id ? '?company=' + req.body.company_id : ''));
  }
}));

// ---- Engineers may create projects for a company (same page as admin) ----
router.get('/projects/new', asyncHandler(async (req, res) => {
  res.render('admin/project-form', { project: null, companies: await allCompanies(), formAction: '/staff/projects/new' });
}));
router.post('/projects/new', asyncHandler(async (req, res) => {
  try {
    const { company_id, name = '', description = '' } = req.body;
    const company = await db.get(`SELECT * FROM companies WHERE id = $1`, [+company_id]);
    if (!company) throw new Error('Select a valid company.');
    if (!name.trim()) throw new Error('Project name is required.');
    const r = await db.get(
      `INSERT INTO projects (company_id, name, description) VALUES ($1, $2, $3) RETURNING id`,
      [company.id, name.trim(), description]
    );
    await audit(res.locals.user.id, 'project.create', `${name} for ${company.name}`);
    flash(req, 'success', `Project "${name}" created for ${company.name}.`);
    // both roles land on a configure page where they can add custom fields
    res.redirect(res.locals.user.is_admin ? '/admin/projects/' + r.id + '/edit' : '/staff/projects/' + r.id + '/edit');
  } catch (e) {
    flash(req, 'error', e.message);
    res.redirect('/staff/projects/new');
  }
}));

// ---- Engineers may fully configure projects (same page and powers as admin) ----
const staffProject = id => db.get(
  `SELECT p.*, c.name AS company_name FROM projects p JOIN companies c ON c.id = p.company_id WHERE p.id = $1`,
  [+id]
);

router.get('/projects/:id/edit', asyncHandler(async (req, res) => {
  const project = await staffProject(req.params.id);
  if (!project) return res.status(404).send('Project not found');
  const [fields, emails, custUsers, staffUsers, companies] = await Promise.all([
    db.all(`SELECT * FROM project_fields WHERE project_id = $1 ORDER BY sort_order, id`, [project.id]),
    db.all(`SELECT * FROM project_digest_emails WHERE project_id = $1 ORDER BY email`, [project.id]),
    db.all(
      `SELECT u.*, (SELECT 1 FROM project_users pu WHERE pu.project_id = $1 AND pu.user_id = u.id) AS allocated
       FROM users u WHERE u.role = 'customer' AND u.company_id = $2 ORDER BY u.name`,
      [project.id, project.company_id]
    ),
    db.all(
      `SELECT u.*, (SELECT 1 FROM project_users pu WHERE pu.project_id = $1 AND pu.user_id = u.id) AS allocated
       FROM users u WHERE u.role = 'staff' ORDER BY u.name`,
      [project.id]
    ),
    allCompanies()
  ]);
  res.render('admin/project-form', {
    project, fields, emails, custUsers, staffUsers, companies, formBase: '/staff'
  });
}));
router.post('/projects/:id', asyncHandler(async (req, res) => {
  const { company_id, name = '', description = '' } = req.body;
  try {
    await db.run(
      `UPDATE projects SET company_id = $1, name = $2, description = $3 WHERE id = $4`,
      [+company_id, name.trim(), description, +req.params.id]
    );
    flash(req, 'success', 'Project updated.');
  } catch (e) { flash(req, 'error', e.message); }
  res.redirect('/staff/projects/' + req.params.id + '/edit');
}));
router.post('/projects/:id/fields', asyncHandler(async (req, res) => {
  const { label = '', type = 'text', options = '', required } = req.body;
  const pid = +req.params.id;
  if (!(await staffProject(pid))) return res.status(404).send('Project not found');
  if (!label.trim()) { flash(req, 'error', 'Field label is required.'); return res.redirect('/staff/projects/' + pid + '/edit'); }
  const maxRow = await db.get(`SELECT COALESCE(MAX(sort_order), 0) AS m FROM project_fields WHERE project_id = $1`, [pid]);
  let opts = '[]';
  if (type === 'select') opts = JSON.stringify(options.split(/[\n,]/).map(s => s.trim()).filter(Boolean));
  await db.run(
    `INSERT INTO project_fields (project_id, label, type, options, required, sort_order) VALUES ($1, $2, $3, $4, $5, $6)`,
    [pid, label.trim(), ['text', 'textarea', 'date', 'select'].includes(type) ? type : 'text',
      opts, required ? 1 : 0, maxRow.m + 1]
  );
  await audit(res.locals.user.id, 'project.field_add', `project=${pid} label=${label.trim()}`);
  flash(req, 'success', 'Field added.');
  res.redirect('/staff/projects/' + pid + '/edit');
}));
router.post('/fields/:id/update', asyncHandler(async (req, res) => {
  const f = await db.get(`SELECT * FROM project_fields WHERE id = $1`, [+req.params.id]);
  if (!f) return res.status(404).send('Field not found');
  const { label = f.label, type = f.type, options = '', required } = req.body;
  let opts = f.options;
  if (type === 'select') opts = JSON.stringify(options.split(/[\n,]/).map(s => s.trim()).filter(Boolean));
  await db.run(
    `UPDATE project_fields SET label = $1, type = $2, options = $3, required = $4 WHERE id = $5`,
    [label.trim(), ['text', 'textarea', 'date', 'select'].includes(type) ? type : f.type, opts, required ? 1 : 0, f.id]
  );
  flash(req, 'success', 'Field updated.');
  res.redirect('/staff/projects/' + f.project_id + '/edit');
}));
router.post('/fields/:id/delete', asyncHandler(async (req, res) => {
  const f = await db.get(`SELECT * FROM project_fields WHERE id = $1`, [+req.params.id]);
  if (!f) return res.status(404).send('Field not found');
  try { await db.run(`DELETE FROM project_fields WHERE id = $1`, [f.id]); flash(req, 'success', 'Field deleted.'); }
  catch { flash(req, 'error', 'Field has stored ticket values; it cannot be deleted.'); }
  res.redirect('/staff/projects/' + f.project_id + '/edit');
}));

// ---- Daily digest email list ----
router.post('/projects/:id/emails', asyncHandler(async (req, res) => {
  const pid = +req.params.id;
  if (!(await staffProject(pid))) return res.status(404).send('Project not found');
  const emails = (req.body.emails || '').split(/[\s,;]+/).map(s => s.trim()).filter(s => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(s));
  if (!emails.length) flash(req, 'error', 'No valid email addresses provided.');
  for (const e of emails) {
    await db.run(
      `INSERT INTO project_digest_emails (project_id, email) VALUES ($1, $2) ON CONFLICT (project_id, email) DO NOTHING`,
      [pid, e.toLowerCase()]
    );
  }
  if (emails.length) flash(req, 'success', `${emails.length} recipient(s) saved.`);
  res.redirect('/staff/projects/' + pid + '/edit');
}));
router.post('/emails/:id/delete', asyncHandler(async (req, res) => {
  const e = await db.get(`SELECT * FROM project_digest_emails WHERE id = $1`, [+req.params.id]);
  if (!e) return res.status(404).send('Recipient not found');
  await db.run(`DELETE FROM project_digest_emails WHERE id = $1`, [e.id]);
  res.redirect('/staff/projects/' + e.project_id + '/edit');
}));

// ---- Customer user allocation (same rules as admin) ----
// Empty selection = project open to the whole company.
router.post('/projects/:id/users', asyncHandler(async (req, res) => {
  const pid = +req.params.id;
  const project = await db.get(`SELECT * FROM projects WHERE id = $1`, [pid]);
  if (!project) return res.status(404).send('Project not found');
  const ids = [].concat(req.body.user_ids || []).map(Number).filter(n => n > 0);
  const valid = ids.length
    ? (await db.all(
        `SELECT id FROM users WHERE id IN (${ids.map((_, i) => `$${i + 1}`).join(',')}) AND role = 'customer' AND company_id = $${ids.length + 1}`,
        [...ids, project.company_id]
      )).map(r => r.id)
    : [];
  await db.transaction(async (tx) => {
    await tx.run(`DELETE FROM project_users WHERE project_id = $1 AND user_id IN (SELECT id FROM users WHERE role = 'customer')`, [pid]);
    for (const uid of valid) {
      await tx.run(`INSERT INTO project_users (project_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [pid, uid]);
    }
  });
  await audit(res.locals.user.id, 'project.users_allocate', `project=${project.name} users=[${valid.join(',')}]`);
  flash(req, 'success', valid.length
    ? `Project allocated to ${valid.length} customer user(s). They will only see this project's tickets.`
    : 'Allocation cleared — the project is visible to all customer users of the company.');
  res.redirect('/staff/projects/' + pid + '/edit');
}));

// ---- Internal team roster ----
router.post('/projects/:id/team', asyncHandler(async (req, res) => {
  const pid = +req.params.id;
  const project = await db.get(`SELECT * FROM projects WHERE id = $1`, [pid]);
  if (!project) return res.status(404).send('Project not found');
  const ids = [].concat(req.body.user_ids || []).map(Number).filter(n => n > 0);
  const valid = ids.length
    ? (await db.all(
        `SELECT id FROM users WHERE id IN (${ids.map((_, i) => `$${i + 1}`).join(',')}) AND role = 'staff'`,
        ids
      )).map(r => r.id)
    : [];
  await db.transaction(async (tx) => {
    await tx.run(`DELETE FROM project_users WHERE project_id = $1 AND user_id IN (SELECT id FROM users WHERE role = 'staff')`, [pid]);
    for (const uid of valid) {
      await tx.run(`INSERT INTO project_users (project_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [pid, uid]);
    }
  });
  await audit(res.locals.user.id, 'project.team_allocate', `project=${project.name} staff=[${valid.join(',')}]`);
  flash(req, 'success', valid.length
    ? `Internal team set: ${valid.length} member(s) on this project.`
    : 'Internal team roster cleared.');
  res.redirect('/staff/projects/' + pid + '/edit');
}));

// ---- Exports ----
router.get('/export.csv', asyncHandler(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const inline = req.query.inline === '1';
  res.setHeader('Content-Type', inline ? 'text/plain; charset=utf-8' : 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', inline ? 'inline; filename="tickets-all.csv"' : 'attachment; filename="tickets-all.csv"');
  res.send(toCSV(exportRows(await queryTickets(buildFilter(req)))));
}));
router.get('/export.pdf', asyncHandler(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const buf = await ticketListPdf(await queryTickets(buildFilter(req)), { title: 'All Support Tickets — Engineering View' });
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', req.query.inline === '1' ? 'inline; filename="tickets-all.pdf"' : 'attachment; filename="tickets-all.pdf"');
  res.send(buf);
}));

module.exports = router;
