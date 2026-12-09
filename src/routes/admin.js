const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const db = require('../db');
const { requireAdmin, flash, asyncHandler } = require('../middleware/auth');
const { hashPassword, getSetting, setSetting, audit, parseCSV, toCSV, fmtDateTime } = require('../lib/helpers');
const { sendMail, transporterConfigured } = require('../lib/mailer');
const { runDigest } = require('../lib/digest');
const { upload, cleanupFiles, attachmentPath } = require('../lib/upload');

const router = express.Router();
router.use(requireAdmin);

const isUniqueErr = (e) => e && (e.code === '23505' || /unique/i.test(e.message));

// ================= Dashboard =================
router.get('/', asyncHandler(async (req, res) => {
  const [companies, projects, users, openTickets, totalTickets, recent] = await Promise.all([
    db.get(`SELECT COUNT(*)::int AS c FROM companies`),
    db.get(`SELECT COUNT(*)::int AS c FROM projects`),
    db.get(`SELECT COUNT(*)::int AS c FROM users`),
    db.get(`SELECT COUNT(*)::int AS c FROM tickets WHERE status IN ('Open','In Progress','Pending Customer')`),
    db.get(`SELECT COUNT(*)::int AS c FROM tickets`),
    db.all(
      `SELECT t.*, p.name AS project_name, c.name AS company_name FROM tickets t
       JOIN projects p ON p.id = t.project_id JOIN companies c ON c.id = t.company_id
       ORDER BY t.issued_at DESC LIMIT 10`
    )
  ]);
  const stats = {
    companies: companies.c,
    projects: projects.c,
    users: users.c,
    openTickets: openTickets.c,
    totalTickets: totalTickets.c
  };
  res.render('admin/dashboard', { stats, recent });
}));

// ================= Companies =================
router.get('/companies', asyncHandler(async (req, res) => {
  const companies = await db.all(
    `SELECT c.*,
       (SELECT COUNT(*)::int FROM projects p WHERE p.company_id = c.id) AS project_count,
       (SELECT COUNT(*)::int FROM users u WHERE u.company_id = c.id) AS user_count
     FROM companies c ORDER BY c.name`
  );
  res.render('admin/companies', { companies });
}));
router.post('/companies', asyncHandler(async (req, res) => {
  const name = (req.body.name || '').trim();
  if (!name) { flash(req, 'error', 'Company name is required.'); return res.redirect('/admin/companies'); }
  try {
    await db.run(`INSERT INTO companies (name) VALUES ($1)`, [name]);
    await audit(res.locals.user.id, 'company.create', name);
    flash(req, 'success', `Company "${name}" created.`);
  } catch (e) {
    flash(req, 'error', isUniqueErr(e) ? 'A company with that name already exists.' : e.message);
  }
  res.redirect('/admin/companies');
}));
router.post('/companies/:id/delete', asyncHandler(async (req, res) => {
  try {
    const c = await db.get(`SELECT * FROM companies WHERE id = $1`, [+req.params.id]);
    if (!c) return res.redirect('/admin/companies');
    await db.run(`DELETE FROM companies WHERE id = $1`, [c.id]);
    await audit(res.locals.user.id, 'company.delete', c.name);
    flash(req, 'success', `Company "${c.name}" deleted.`);
  } catch (e) {
    flash(req, 'error', 'Cannot delete: remove its projects and users first (foreign keys).');
  }
  res.redirect('/admin/companies');
}));

// ================= Projects =================
router.get('/projects', asyncHandler(async (req, res) => {
  const projects = await db.all(
    `SELECT p.*, c.name AS company_name,
       (SELECT COUNT(*)::int FROM project_fields f WHERE f.project_id = p.id) AS field_count,
       (SELECT COUNT(*)::int FROM project_digest_emails e WHERE e.project_id = p.id) AS email_count,
       (SELECT COUNT(*)::int FROM tickets t WHERE t.project_id = p.id) AS ticket_count,
       (SELECT STRING_AGG(u.name, ', ' ORDER BY u.name) FROM project_users pu JOIN users u ON u.id = pu.user_id
         WHERE pu.project_id = p.id AND u.role = 'customer') AS customer_users,
       (SELECT STRING_AGG(u.name, ', ' ORDER BY u.name) FROM project_users pu JOIN users u ON u.id = pu.user_id
         WHERE pu.project_id = p.id AND u.role = 'staff') AS team_members
     FROM projects p JOIN companies c ON c.id = p.company_id ORDER BY c.name, p.name`
  );
  res.render('admin/projects', { projects });
}));
router.get('/projects/new', asyncHandler(async (req, res) => {
  res.render('admin/project-form', { project: null, companies: await db.all(`SELECT * FROM companies ORDER BY name`) });
}));
router.post('/projects', asyncHandler(async (req, res) => {
  const { company_id, name = '', description = '' } = req.body;
  try {
    const r = await db.get(
      `INSERT INTO projects (company_id, name, description) VALUES ($1, $2, $3) RETURNING id`,
      [+company_id, name.trim(), description]
    );
    await audit(res.locals.user.id, 'project.create', name);
    flash(req, 'success', `Project "${name}" created. Now configure its custom fields.`);
    res.redirect('/admin/projects/' + r.id + '/edit');
  } catch (e) {
    flash(req, 'error', isUniqueErr(e) ? 'That project name already exists for this company.' : 'Company and name are required.');
    res.redirect('/admin/projects/new');
  }
}));
router.get('/projects/:id/edit', asyncHandler(async (req, res) => {
  const project = await db.get(
    `SELECT p.*, c.name AS company_name FROM projects p JOIN companies c ON c.id = p.company_id WHERE p.id = $1`,
    [+req.params.id]
  );
  if (!project) return res.status(404).render('error', { message: 'Project not found' });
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
    db.all(`SELECT * FROM companies ORDER BY name`)
  ]);
  res.render('admin/project-form', { project, fields, emails, custUsers, staffUsers, companies });
}));
// Allocate customer users (same company) to this project. Empty selection = open to whole company.
router.post('/projects/:id/users', asyncHandler(async (req, res) => {
  const pid = +req.params.id;
  const project = await db.get(`SELECT * FROM projects WHERE id = $1`, [pid]);
  if (!project) return res.status(404).send('Project not found');
  const ids = [].concat(req.body.user_ids || []).map(Number).filter(n => n > 0);
  // only accept users of the project's own company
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
  res.redirect('/admin/projects/' + pid + '/edit');
}));
// Internal team roster for the project. Staff see all tickets regardless of
// this list; it records who is on the project team (work logs capture authorship).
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
  res.redirect('/admin/projects/' + pid + '/edit');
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
  res.redirect('/admin/projects/' + req.params.id + '/edit');
}));
router.post('/projects/:id/delete', asyncHandler(async (req, res) => {
  try {
    await db.run(`DELETE FROM project_fields WHERE project_id = $1`, [+req.params.id]);
    await db.run(`DELETE FROM project_digest_emails WHERE project_id = $1`, [+req.params.id]);
    await db.run(`DELETE FROM projects WHERE id = $1`, [+req.params.id]);
    flash(req, 'success', 'Project deleted.');
  } catch (e) { flash(req, 'error', 'Cannot delete: project has tickets. Keep it or delete its tickets first.'); }
  res.redirect('/admin/projects');
}));

// ---- Dynamic form builder ----
router.post('/projects/:id/fields', asyncHandler(async (req, res) => {
  const { label = '', type = 'text', options = '', required } = req.body;
  const pid = +req.params.id;
  if (!label.trim()) { flash(req, 'error', 'Field label is required.'); return res.redirect('/admin/projects/' + pid + '/edit'); }
  const maxRow = await db.get(`SELECT COALESCE(MAX(sort_order), 0) AS m FROM project_fields WHERE project_id = $1`, [pid]);
  let opts = '[]';
  if (type === 'select') opts = JSON.stringify(options.split(/[\n,]/).map(s => s.trim()).filter(Boolean));
  await db.run(
    `INSERT INTO project_fields (project_id, label, type, options, required, sort_order) VALUES ($1, $2, $3, $4, $5, $6)`,
    [pid, label.trim(), ['text', 'textarea', 'date', 'select'].includes(type) ? type : 'text',
      opts, required ? 1 : 0, maxRow.m + 1]
  );
  flash(req, 'success', 'Field added.');
  res.redirect('/admin/projects/' + pid + '/edit');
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
  res.redirect('/admin/projects/' + f.project_id + '/edit');
}));
router.post('/fields/:id/delete', asyncHandler(async (req, res) => {
  const f = await db.get(`SELECT * FROM project_fields WHERE id = $1`, [+req.params.id]);
  if (!f) return res.status(404).send('Field not found');
  try { await db.run(`DELETE FROM project_fields WHERE id = $1`, [f.id]); }
  catch { flash(req, 'error', 'Field has stored ticket values; it cannot be deleted.'); }
  res.redirect('/admin/projects/' + f.project_id + '/edit');
}));

// ================= Tickets =================
// Admin-only ticket deletion. Work logs, attachments and custom-field answers
// cascade via foreign keys; attachment files are removed from disk first.
router.post('/tickets/:id/delete', asyncHandler(async (req, res) => {
  const t = await db.get(`SELECT * FROM tickets WHERE id = $1`, [+req.params.id]);
  if (!t) return res.status(404).send('Ticket not found');
  const atts = await db.all(`SELECT stored_name FROM attachments WHERE ticket_id = $1`, [t.id]);
  for (const a of atts) {
    const p = await attachmentPath(a.stored_name);
    if (p) { try { fs.unlinkSync(p); } catch { /* file already gone */ } }
  }
  await db.run(`DELETE FROM tickets WHERE id = $1`, [t.id]);
  await audit(res.locals.user.id, 'ticket.delete', `${t.ticket_no} "${t.title}"`);
  flash(req, 'success', `Ticket ${t.ticket_no} deleted.`);
  res.redirect('/staff');
}));

// ---- Daily digest email list ----
router.post('/projects/:id/emails', asyncHandler(async (req, res) => {
  const pid = +req.params.id;
  const emails = (req.body.emails || '').split(/[\s,;]+/).map(s => s.trim()).filter(s => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(s));
  if (!emails.length) flash(req, 'error', 'No valid email addresses provided.');
  for (const e of emails) {
    await db.run(
      `INSERT INTO project_digest_emails (project_id, email) VALUES ($1, $2) ON CONFLICT (project_id, email) DO NOTHING`,
      [pid, e.toLowerCase()]
    );
  }
  if (emails.length) flash(req, 'success', `${emails.length} recipient(s) saved.`);
  res.redirect('/admin/projects/' + pid + '/edit');
}));
router.post('/emails/:id/delete', asyncHandler(async (req, res) => {
  const e = await db.get(`SELECT * FROM project_digest_emails WHERE id = $1`, [+req.params.id]);
  if (!e) return res.status(404).send('Recipient not found');
  await db.run(`DELETE FROM project_digest_emails WHERE id = $1`, [e.id]);
  res.redirect('/admin/projects/' + e.project_id + '/edit');
}));

// ================= Users =================
router.get('/users', asyncHandler(async (req, res) => {
  const [users, companies] = await Promise.all([
    db.all(
      `SELECT u.*, c.name AS company_name FROM users u LEFT JOIN companies c ON c.id = u.company_id
       ORDER BY u.role, u.name`
    ),
    db.all(`SELECT * FROM companies ORDER BY name`)
  ]);
  res.render('admin/users', { users, companies });
}));
router.post('/users', asyncHandler(async (req, res) => {
  const { user_id = '', email = '', name = '', password = '', is_admin } = req.body;
  const company_id = req.body.company_id || '';
  try {
    const emailClean = email.trim().toLowerCase();
    if (emailClean && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(emailClean)) throw new Error('Enter a valid email address (or leave it blank).');
    if (!name.trim() || !password) throw new Error('Name and password are required.');
    // Rule: company assigned => customer user; no company => internal team (admins exempt)
    const cid = +company_id || null;
    const finalRole = cid && !is_admin ? 'customer' : 'staff';
    const uid = user_id.trim() || await defaultUserId(finalRole);
    await db.run(
      `INSERT INTO users (user_id, email, password_hash, name, role, is_admin, company_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [uid, emailClean || null, hashPassword(password), name.trim(),
        finalRole, finalRole === 'staff' && is_admin ? 1 : 0, cid]
    );
    await audit(res.locals.user.id, 'user.create', emailClean || uid);
    flash(req, 'success', `User created (User ID: ${uid}${emailClean ? ', email: ' + emailClean : ''}).`);
  } catch (e) {
    flash(req, 'error', isUniqueErr(e) ? 'Email or User ID already exists.' : e.message);
  }
  res.redirect('/admin/users');
}));
router.post('/users/:id/update', asyncHandler(async (req, res) => {
  const u = await db.get(`SELECT * FROM users WHERE id = $1`, [+req.params.id]);
  if (!u) return res.redirect('/admin/users');
  const { user_id = u.user_id, name = u.name, email = u.email, password, company_id = u.company_id, is_admin, active } = req.body;
  try {
    const emailClean = String(email || '').trim().toLowerCase();
    if (emailClean && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(emailClean)) throw new Error('Enter a valid email address (or leave it blank).');
    const uid = String(user_id || '').trim() || u.user_id;
    if (!uid) throw new Error('User ID is required.');
    if (!String(name || '').trim()) throw new Error('Name is required.');
    // Rule: company assigned => customer user; company cleared => internal team (admins exempt)
    const cid = +company_id || null;
    const role = cid && !u.is_admin ? 'customer' : (u.role === 'customer' && !cid ? 'staff' : u.role);
    const converted = role !== u.role;
    // Guard the admin roster: the delete route refuses to remove the last admin or
    // let you delete yourself, so the edit form must not be a way around that.
    const losingAdmin = u.role === 'staff' && u.is_admin && (role !== 'staff' || !is_admin || !active);
    if (u.id === res.locals.user.id && losingAdmin)
      throw new Error('You cannot remove your own administrator privileges or deactivate your own account.');
    if (losingAdmin && u.id !== res.locals.user.id) {
      const others = await db.get(
        `SELECT COUNT(*)::int AS c FROM users WHERE role = 'staff' AND is_admin = 1 AND active = 1 AND id <> $1`,
        [u.id]
      );
      if (!others.c) throw new Error('Cannot remove administrator rights from the last active administrator.');
    }
    await db.run(
      `UPDATE users
       SET user_id = $1, name = $2, email = $3, role = $4, company_id = $5, is_admin = $6, active = $7,
           password_hash = COALESCE($8, password_hash)
       WHERE id = $9`,
      [uid, name.trim(), emailClean || null, role, cid,
        role === 'staff' && is_admin ? 1 : 0, active ? 1 : 0,
        password ? hashPassword(password) : null, u.id]
    );
    await audit(res.locals.user.id, 'user.update', uid);
    flash(req, 'success', converted
      ? (role === 'staff'
        ? 'User updated — no company selected, so the account was converted to Internal Team.'
        : 'User updated — a company is assigned, so the account was converted to Customer User.')
      : 'User updated.');
  } catch (e) {
    flash(req, 'error', isUniqueErr(e) ? 'That User ID or email is already taken.' : e.message);
  }
  res.redirect('/admin/users');
}));

router.post('/users/:id/delete', asyncHandler(async (req, res) => {
  const u = await db.get(`SELECT * FROM users WHERE id = $1`, [+req.params.id]);
  if (!u) return res.redirect('/admin/users');
  if (u.id === res.locals.user.id) { flash(req, 'error', 'You cannot delete your own account. Ask another administrator.'); return res.redirect('/admin/users'); }
  if (u.role === 'staff' && u.is_admin) {
    const adminRow = await db.get(`SELECT COUNT(*)::int AS c FROM users WHERE role = 'staff' AND is_admin = 1 AND active = 1`);
    if (adminRow.c <= 1) { flash(req, 'error', 'Cannot delete the last active administrator.'); return res.redirect('/admin/users'); }
  }
  try {
    await db.transaction(async (tx) => {
      // Keep history, drop attribution (all columns are nullable)
      await tx.run(`UPDATE tickets SET created_by = NULL WHERE created_by = $1`, [u.id]);
      await tx.run(`UPDATE tickets SET assignee_id = NULL WHERE assignee_id = $1`, [u.id]);
      await tx.run(`UPDATE work_logs SET author_id = NULL WHERE author_id = $1`, [u.id]);
      await tx.run(`UPDATE attachments SET uploaded_by = NULL WHERE uploaded_by = $1`, [u.id]);
      await tx.run(`UPDATE audit_log SET user_id = NULL WHERE user_id = $1`, [u.id]);
      await tx.run(`DELETE FROM users WHERE id = $1`, [u.id]);
    });
    await audit(res.locals.user.id, 'user.delete', `${u.user_id} (${u.name})`);
    flash(req, 'success', `User ${u.user_id} deleted.`);
  } catch (e) { flash(req, 'error', 'Could not delete user: ' + e.message); }
  res.redirect('/admin/users');
}));

async function defaultUserId(role) {
  const prefix = role === 'staff' ? 'ENG' : 'CUST';
  const row = await db.get(`SELECT COUNT(*)::int AS c FROM users WHERE role = $1`, [role]);
  let n = row.c + 1;
  let id = `${prefix}-${String(1000 + n)}`;
  while (await db.get(`SELECT 1 FROM users WHERE user_id = $1`, [id])) {
    n++;
    id = `${prefix}-${String(1000 + n)}`;
  }
  return id;
}

// ================= CSV bulk import =================
const importCache = new Map(); // token -> rows

const CSV_TEMPLATE = [
  ['user_id', 'email', 'name', 'password', 'role', 'company', 'is_admin', 'active'],
  ['CUST-1042', 'jane@acme.com', 'Jane Doe', 'ChangeMe123', 'customer', 'Acme Manufacturing', '0', '1'],
  ['', 'bob@acme.com', 'Bob Lee', 'ChangeMe123', 'customer', 'Acme Manufacturing', '0', '1'],
  ['ENG-2001', 'sam@yoursite.com', 'Sam Engineer', 'ChangeMe123', 'staff', '', '0', '1'],
  ['ENG-2002', '', 'Field Tech (no email)', 'ChangeMe123', 'staff', '', '0', '1']
];

router.get('/users/import/template', (req, res) => {
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="user-import-example.csv"');
  res.send(toCSV(CSV_TEMPLATE));
});

async function validateImportRows(rows) {
  if (!rows.length) return { header: [], items: [], error: 'The CSV file is empty.' };
  const header = rows[0].map(h => h.trim().toLowerCase());
  const idx = name => header.indexOf(name);
  if (idx('email') < 0 || idx('name') < 0 || idx('password') < 0 || idx('role') < 0)
    return { header, items: [], error: 'CSV must contain at least: name, password, role, and either email or user_id (see template).' };
  const seenEmails = new Set();
  const seenUserIds = new Set();
  const items = [];
  for (let i = 0; i < rows.slice(1).length; i++) {
    const r = rows[i + 1];
    const get = k => (r[idx(k)] || '').trim();
    const email = get('email').toLowerCase();
    const name = get('name');
    const password = get('password');
    const role = get('role').toLowerCase();
    const company = get('company');
    const userId = get('user_id');
    const errors = [];
    if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) errors.push('invalid email');
    if (!email && !userId) errors.push('email or user_id required');
    if (!name) errors.push('name required');
    if (!password) errors.push('password required');
    if (!['customer', 'staff'].includes(role)) errors.push('role must be customer or staff');
    let companyRow = null;
    if (role === 'customer') {
      companyRow = await db.get(`SELECT * FROM companies WHERE lower(name) = lower($1)`, [company]);
      if (!companyRow) errors.push('company not found (create it first)');
    }
    if (email && (await db.get(`SELECT 1 FROM users WHERE lower(email) = $1`, [email]))) errors.push('email already exists');
    if (userId && (await db.get(`SELECT 1 FROM users WHERE user_id = $1`, [userId]))) errors.push('user_id already exists');
    if (email && seenEmails.has(email)) errors.push('duplicate email in file');
    if (userId && seenUserIds.has(userId)) errors.push('duplicate user_id in file');
    if (email) seenEmails.add(email);
    if (userId) seenUserIds.add(userId);
    items.push({
      line: i + 2, user_id: userId, email, name, password, role, company,
      is_admin: ['1', 'true', 'yes'].includes(get('is_admin').toLowerCase()),
      active: !['0', 'false', 'no'].includes((get('active') || '1').toLowerCase()),
      companyId: companyRow ? companyRow.id : null, errors
    });
  }
  return { header, items, error: null };
}

router.get('/users/import', (req, res) => {
  res.render('admin/csv-import', { preview: null, token: null, error: null, result: null });
});

router.post('/users/import', upload.single('csv'), asyncHandler(async (req, res) => {
  if (!req.file) { cleanupFiles(req.files); flash(req, 'error', 'Please choose a .csv file.'); return res.redirect('/admin/users/import'); }
  try {
    const text = fs.readFileSync(req.file.path, 'utf8');
    fs.unlinkSync(req.file.path);
    const { items, error } = await validateImportRows(parseCSV(text));
    if (error) return res.render('admin/csv-import', { preview: null, token: null, error, result: null });
    const token = crypto.randomBytes(12).toString('hex');
    importCache.set(token, { items, at: Date.now() });
    for (const [k, v] of importCache) if (Date.now() - v.at > 30 * 60 * 1000) importCache.delete(k);
    res.render('admin/csv-import', { preview: items, token, error: null, result: null });
  } catch (e) {
    cleanupFiles([req.file]);
    res.render('admin/csv-import', { preview: null, token: null, error: 'Could not read CSV: ' + e.message, result: null });
  }
}));

router.post('/users/import/confirm', asyncHandler(async (req, res) => {
  const cached = importCache.get(req.body.token);
  if (!cached) { flash(req, 'error', 'Import session expired, please upload the file again.'); return res.redirect('/admin/users/import'); }
  importCache.delete(req.body.token);
  let created = 0; const skipped = [];
  for (const it of cached.items) {
    if (it.errors.length) { skipped.push(`Line ${it.line}: ${it.email || '(no email)'} — ${it.errors.join('; ')}`); continue; }
    try {
      const uid = it.user_id || await defaultUserId(it.role);
      await db.run(
        `INSERT INTO users (user_id, email, password_hash, name, role, is_admin, company_id, active)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [uid, it.email || null, hashPassword(it.password), it.name,
          it.role, it.role === 'staff' && it.is_admin ? 1 : 0, it.companyId, it.active ? 1 : 0]
      );
      created++;
    } catch (e) { skipped.push(`Line ${it.line}: ${e.message}`); }
  }
  await audit(res.locals.user.id, 'user.csv_import', `created=${created} skipped=${skipped.length}`);
  res.render('admin/csv-import', {
    preview: null, token: null, error: null,
    result: { created, skipped }
  });
}));

// ================= Settings =================
const SETTING_KEYS = ['company_name', 'smtp_host', 'smtp_port', 'smtp_secure', 'smtp_user', 'smtp_pass',
  'smtp_from', 'attachments_dir', 'logo_path'];

router.get('/settings', asyncHandler(async (req, res) => {
  const settings = {};
  for (const k of SETTING_KEYS) settings[k] = await getSetting(k);
  settings.smtp_pass = settings.smtp_pass ? '••••••••' : '';
  res.render('admin/settings', { settings, smtpReady: await transporterConfigured() });
}));
router.post('/settings', asyncHandler(async (req, res) => {
  for (const k of SETTING_KEYS) {
    if (k === 'smtp_pass' && req.body[k] === '••••••••') continue; // keep stored password
    // Only plain strings: an array/object in the body would crash .trim().
    if (typeof req.body[k] === 'string') await setSetting(k, req.body[k].trim());
  }
  await audit(res.locals.user.id, 'settings.update', 'system settings changed');
  flash(req, 'success', 'Settings saved.');
  res.redirect('/admin/settings');
}));
router.post('/settings/test-smtp', asyncHandler(async (req, res) => {
  const to = (req.body.test_to || '').trim();
  if (!to) { flash(req, 'error', 'Enter a recipient address for the test email.'); return res.redirect('/admin/settings'); }
  const r = await sendMail({ to, subject: 'SMTP test — Support Portal', html: '<p>SMTP settings are working. ✅</p>' });
  flash(req, r.ok ? 'success' : 'error', r.ok ? `Test email sent to ${to}.` : 'SMTP failed: ' + r.error);
  res.redirect('/admin/settings');
}));
router.post('/settings/test-digest', asyncHandler(async (req, res) => {
  const results = await runDigest({ manual: true });
  if (!results.length) flash(req, 'error', 'No digests sent — a project needs at least one recipient email and one open ticket.');
  else flash(req, 'success', `Digest run complete: ${results.map(r => `${r.project} → ${r.recipients} recipient(s) ${r.ok ? '✔' : '✖ ' + r.error}`).join(' | ')}`);
  res.redirect('/admin/settings');
}));

// ================= Audit log =================
router.get('/audit', asyncHandler(async (req, res) => {
  const entries = await db.all(
    `SELECT a.*, u.name AS user_name FROM audit_log a LEFT JOIN users u ON u.id = a.user_id
     ORDER BY a.id DESC LIMIT 300`
  );
  res.render('admin/audit', { entries, fmtDateTime });
}));

module.exports = router;
