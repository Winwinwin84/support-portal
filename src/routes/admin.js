const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const db = require('../db');
const { requireAdmin, flash } = require('../middleware/auth');
const { hashPassword, getSetting, setSetting, audit, parseCSV, toCSV, fmtDateTime } = require('../lib/helpers');
const { sendMail, transporterConfigured } = require('../lib/mailer');
const { runDigest } = require('../lib/digest');
const { upload, cleanupFiles, attachmentPath } = require('../lib/upload');

const router = express.Router();
router.use(requireAdmin);

// ================= Dashboard =================
router.get('/', (req, res) => {
  const stats = {
    companies: db.prepare(`SELECT COUNT(*) c FROM companies`).get().c,
    projects: db.prepare(`SELECT COUNT(*) c FROM projects`).get().c,
    users: db.prepare(`SELECT COUNT(*) c FROM users`).get().c,
    openTickets: db.prepare(`SELECT COUNT(*) c FROM tickets WHERE status IN ('Open','In Progress','Pending Customer')`).get().c,
    totalTickets: db.prepare(`SELECT COUNT(*) c FROM tickets`).get().c
  };
  const recent = db.prepare(`
    SELECT t.*, p.name AS project_name, c.name AS company_name FROM tickets t
    JOIN projects p ON p.id=t.project_id JOIN companies c ON c.id=t.company_id
    ORDER BY t.issued_at DESC LIMIT 10`).all();
  res.render('admin/dashboard', { stats, recent });
});

// ================= Companies =================
router.get('/companies', (req, res) => {
  const companies = db.prepare(`
    SELECT c.*,
      (SELECT COUNT(*) FROM projects p WHERE p.company_id=c.id) AS project_count,
      (SELECT COUNT(*) FROM users u WHERE u.company_id=c.id) AS user_count
    FROM companies c ORDER BY c.name`).all();
  res.render('admin/companies', { companies });
});
router.post('/companies', (req, res) => {
  const name = (req.body.name || '').trim();
  if (!name) { flash(req, 'error', 'Company name is required.'); return res.redirect('/admin/companies'); }
  try {
    db.prepare(`INSERT INTO companies (name) VALUES (?)`).run(name);
    audit(res.locals.user.id, 'company.create', name);
    flash(req, 'success', `Company "${name}" created.`);
  } catch (e) {
    flash(req, 'error', /UNIQUE/.test(e.message) ? 'A company with that name already exists.' : e.message);
  }
  res.redirect('/admin/companies');
});
router.post('/companies/:id/delete', (req, res) => {
  try {
    const c = db.prepare(`SELECT * FROM companies WHERE id=?`).get(+req.params.id);
    db.prepare(`DELETE FROM companies WHERE id=?`).run(c.id);
    audit(res.locals.user.id, 'company.delete', c.name);
    flash(req, 'success', `Company "${c.name}" deleted.`);
  } catch (e) {
    flash(req, 'error', 'Cannot delete: remove its projects and users first (foreign keys).');
  }
  res.redirect('/admin/companies');
});

// ================= Projects =================
router.get('/projects', (req, res) => {
  const projects = db.prepare(`
    SELECT p.*, c.name AS company_name,
      (SELECT COUNT(*) FROM project_fields f WHERE f.project_id=p.id) AS field_count,
      (SELECT COUNT(*) FROM project_digest_emails e WHERE e.project_id=p.id) AS email_count,
      (SELECT COUNT(*) FROM tickets t WHERE t.project_id=p.id) AS ticket_count,
      (SELECT GROUP_CONCAT(u.name, ', ') FROM project_users pu JOIN users u ON u.id=pu.user_id
        WHERE pu.project_id=p.id AND u.role='customer' ORDER BY u.name) AS customer_users,
      (SELECT GROUP_CONCAT(u.name, ', ') FROM project_users pu JOIN users u ON u.id=pu.user_id
        WHERE pu.project_id=p.id AND u.role='staff' ORDER BY u.name) AS team_members
    FROM projects p JOIN companies c ON c.id=p.company_id ORDER BY c.name, p.name`).all();
  res.render('admin/projects', { projects });
});
router.get('/projects/new', (req, res) => {
  res.render('admin/project-form', { project: null, companies: db.prepare(`SELECT * FROM companies ORDER BY name`).all() });
});
router.post('/projects', (req, res) => {
  const { company_id, name = '', description = '' } = req.body;
  try {
    const r = db.prepare(`INSERT INTO projects (company_id,name,description) VALUES (?,?,?)`)
      .run(+company_id, name.trim(), description);
    audit(res.locals.user.id, 'project.create', name);
    flash(req, 'success', `Project "${name}" created. Now configure its custom fields.`);
    res.redirect('/admin/projects/' + r.lastInsertRowid + '/edit');
  } catch (e) {
    flash(req, 'error', /UNIQUE/.test(e.message) ? 'That project name already exists for this company.' : 'Company and name are required.');
    res.redirect('/admin/projects/new');
  }
});
router.get('/projects/:id/edit', (req, res) => {
  const project = db.prepare(`
    SELECT p.*, c.name AS company_name FROM projects p JOIN companies c ON c.id=p.company_id WHERE p.id=?`).get(+req.params.id);
  if (!project) return res.status(404).render('error', { message: 'Project not found' });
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
    companies: db.prepare(`SELECT * FROM companies ORDER BY name`).all()
  });
});
// Allocate customer users (same company) to this project. Empty selection = open to whole company.
router.post('/projects/:id/users', (req, res) => {
  const pid = +req.params.id;
  const project = db.prepare(`SELECT * FROM projects WHERE id=?`).get(pid);
  if (!project) return res.status(404).send('Project not found');
  const ids = [].concat(req.body.user_ids || []).map(Number).filter(n => n > 0);
  // only accept users of the project's own company
  const valid = ids.length
    ? db.prepare(`SELECT id FROM users WHERE id IN (${ids.map(() => '?').join(',')}) AND role='customer' AND company_id=?`)
        .all(...ids, project.company_id).map(r => r.id)
    : [];
  db.transaction(() => {
    db.prepare(`DELETE FROM project_users WHERE project_id=? AND user_id IN (SELECT id FROM users WHERE role='customer')`).run(pid);
    const ins = db.prepare(`INSERT OR IGNORE INTO project_users (project_id, user_id) VALUES (?,?)`);
    valid.forEach(uid => ins.run(pid, uid));
  })();
  audit(res.locals.user.id, 'project.users_allocate',
    `project=${project.name} users=[${valid.join(',')}]`);
  flash(req, 'success', valid.length
    ? `Project allocated to ${valid.length} customer user(s). They will only see this project's tickets.`
    : 'Allocation cleared — the project is visible to all customer users of the company.');
  res.redirect('/admin/projects/' + pid + '/edit');
});
// Internal team roster for the project. Staff see all tickets regardless of
// this list; it records who is on the project team (work logs capture authorship).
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
  audit(res.locals.user.id, 'project.team_allocate',
    `project=${project.name} staff=[${valid.join(',')}]`);
  flash(req, 'success', valid.length
    ? `Internal team set: ${valid.length} member(s) on this project.`
    : 'Internal team roster cleared.');
  res.redirect('/admin/projects/' + pid + '/edit');
});
router.post('/projects/:id', (req, res) => {
  const { company_id, name = '', description = '' } = req.body;
  try {
    db.prepare(`UPDATE projects SET company_id=?, name=?, description=? WHERE id=?`)
      .run(+company_id, name.trim(), description, +req.params.id);
    flash(req, 'success', 'Project updated.');
  } catch (e) { flash(req, 'error', e.message); }
  res.redirect('/admin/projects/' + req.params.id + '/edit');
});
router.post('/projects/:id/delete', (req, res) => {
  try {
    db.prepare(`DELETE FROM project_fields WHERE project_id=?`).run(+req.params.id);
    db.prepare(`DELETE FROM project_digest_emails WHERE project_id=?`).run(+req.params.id);
    db.prepare(`DELETE FROM projects WHERE id=?`).run(+req.params.id);
    flash(req, 'success', 'Project deleted.');
  } catch (e) { flash(req, 'error', 'Cannot delete: project has tickets. Keep it or delete its tickets first.'); }
  res.redirect('/admin/projects');
});

// ---- Dynamic form builder ----
router.post('/projects/:id/fields', (req, res) => {
  const { label = '', type = 'text', options = '', required } = req.body;
  const pid = +req.params.id;
  if (!label.trim()) { flash(req, 'error', 'Field label is required.'); return res.redirect('/admin/projects/' + pid + '/edit'); }
  const max = db.prepare(`SELECT COALESCE(MAX(sort_order),0) m FROM project_fields WHERE project_id=?`).get(pid).m;
  let opts = '[]';
  if (type === 'select') opts = JSON.stringify(options.split(/[\n,]/).map(s => s.trim()).filter(Boolean));
  db.prepare(`INSERT INTO project_fields (project_id,label,type,options,required,sort_order) VALUES (?,?,?,?,?,?)`)
    .run(pid, label.trim(), ['text', 'textarea', 'date', 'select'].includes(type) ? type : 'text',
      opts, required ? 1 : 0, max + 1);
  flash(req, 'success', 'Field added.');
  res.redirect('/admin/projects/' + pid + '/edit');
});
router.post('/fields/:id/update', (req, res) => {
  const f = db.prepare(`SELECT * FROM project_fields WHERE id=?`).get(+req.params.id);
  const { label = f.label, type = f.type, options = '', required } = req.body;
  let opts = f.options;
  if (type === 'select') opts = JSON.stringify(options.split(/[\n,]/).map(s => s.trim()).filter(Boolean));
  db.prepare(`UPDATE project_fields SET label=?, type=?, options=?, required=? WHERE id=?`)
    .run(label.trim(), ['text', 'textarea', 'date', 'select'].includes(type) ? type : f.type, opts, required ? 1 : 0, f.id);
  flash(req, 'success', 'Field updated.');
  res.redirect('/admin/projects/' + f.project_id + '/edit');
});
router.post('/fields/:id/delete', (req, res) => {
  const f = db.prepare(`SELECT * FROM project_fields WHERE id=?`).get(+req.params.id);
  try { db.prepare(`DELETE FROM project_fields WHERE id=?`).run(f.id); }
  catch { flash(req, 'error', 'Field has stored ticket values; it cannot be deleted.'); }
  res.redirect('/admin/projects/' + f.project_id + '/edit');
});

// ================= Tickets =================
// Admin-only ticket deletion. Work logs, attachments and custom-field answers
// cascade via foreign keys; attachment files are removed from disk first.
router.post('/tickets/:id/delete', (req, res) => {
  const t = db.prepare(`SELECT * FROM tickets WHERE id=?`).get(+req.params.id);
  if (!t) return res.status(404).send('Ticket not found');
  for (const a of db.prepare(`SELECT stored_name FROM attachments WHERE ticket_id=?`).all(t.id)) {
    const p = attachmentPath(a.stored_name);
    if (p) { try { fs.unlinkSync(p); } catch { /* file already gone */ } }
  }
  db.prepare(`DELETE FROM tickets WHERE id=?`).run(t.id);
  audit(res.locals.user.id, 'ticket.delete', `${t.ticket_no} "${t.title}"`);
  flash(req, 'success', `Ticket ${t.ticket_no} deleted.`);
  res.redirect('/staff');
});

// ---- Daily digest email list ----
router.post('/projects/:id/emails', (req, res) => {
  const pid = +req.params.id;
  const emails = (req.body.emails || '').split(/[\s,;]+/).map(s => s.trim()).filter(s => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(s));
  if (!emails.length) flash(req, 'error', 'No valid email addresses provided.');
  const ins = db.prepare(`INSERT OR IGNORE INTO project_digest_emails (project_id,email) VALUES (?,?)`);
  emails.forEach(e => ins.run(pid, e.toLowerCase()));
  if (emails.length) flash(req, 'success', `${emails.length} recipient(s) saved.`);
  res.redirect('/admin/projects/' + pid + '/edit');
});
router.post('/emails/:id/delete', (req, res) => {
  const e = db.prepare(`SELECT * FROM project_digest_emails WHERE id=?`).get(+req.params.id);
  db.prepare(`DELETE FROM project_digest_emails WHERE id=?`).run(e.id);
  res.redirect('/admin/projects/' + e.project_id + '/edit');
});

// ================= Users =================
router.get('/users', (req, res) => {
  const users = db.prepare(`
    SELECT u.*, c.name AS company_name FROM users u LEFT JOIN companies c ON c.id=u.company_id
    ORDER BY u.role, u.name`).all();
  res.render('admin/users', { users, companies: db.prepare(`SELECT * FROM companies ORDER BY name`).all() });
});
router.post('/users', (req, res) => {
  const { user_id = '', email = '', name = '', password = '', role = 'customer', company_id = '', is_admin } = req.body;
  try {
    const emailClean = email.trim().toLowerCase();
    if (emailClean && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(emailClean)) throw new Error('Enter a valid email address (or leave it blank).');
    if (!name.trim() || !password) throw new Error('Name and password are required.');
    // Rule: company assigned => customer user; no company => internal team (admins exempt)
    const cid = +company_id || null;
    const finalRole = cid && !is_admin ? 'customer' : 'staff';
    const uid = user_id.trim() || defaultUserId(finalRole);
    db.prepare(`INSERT INTO users (user_id,email,password_hash,name,role,is_admin,company_id) VALUES (?,?,?,?,?,?,?)`)
      .run(uid, emailClean || null, hashPassword(password), name.trim(),
        finalRole, finalRole === 'staff' && is_admin ? 1 : 0, cid);
    audit(res.locals.user.id, 'user.create', emailClean || uid);
    flash(req, 'success', `User created (User ID: ${uid}${emailClean ? ', email: ' + emailClean : ''}).`);
  } catch (e) {
    flash(req, 'error', /UNIQUE/.test(e.message) ? 'Email or User ID already exists.' : e.message);
  }
  res.redirect('/admin/users');
});
router.post('/users/:id/update', (req, res) => {
  const u = db.prepare(`SELECT * FROM users WHERE id=?`).get(+req.params.id);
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
    db.prepare(`UPDATE users SET user_id=?, name=?, email=?, role=?, company_id=?, is_admin=?, active=?, password_hash=COALESCE(?,password_hash) WHERE id=?`)
      .run(uid, name.trim(), emailClean || null, role, cid,
        role === 'staff' && is_admin ? 1 : 0, active ? 1 : 0,
        password ? hashPassword(password) : null, u.id);
    audit(res.locals.user.id, 'user.update', uid);
    flash(req, 'success', converted
      ? (role === 'staff'
        ? 'User updated — no company selected, so the account was converted to Internal Team.'
        : 'User updated — a company is assigned, so the account was converted to Customer User.')
      : 'User updated.');
  } catch (e) {
    flash(req, 'error', /UNIQUE/.test(e.message) ? 'That User ID or email is already taken.' : e.message);
  }
  res.redirect('/admin/users');
});

router.post('/users/:id/delete', (req, res) => {
  const u = db.prepare(`SELECT * FROM users WHERE id=?`).get(+req.params.id);
  if (!u) return res.redirect('/admin/users');
  if (u.id === res.locals.user.id) { flash(req, 'error', 'You cannot delete your own account. Ask another administrator.'); return res.redirect('/admin/users'); }
  if (u.role === 'staff' && u.is_admin) {
    const adminCount = db.prepare(`SELECT COUNT(*) c FROM users WHERE role='staff' AND is_admin=1 AND active=1`).get().c;
    if (adminCount <= 1) { flash(req, 'error', 'Cannot delete the last active administrator.'); return res.redirect('/admin/users'); }
  }
  try {
    db.transaction(() => {
      // Keep history, drop attribution (all columns are nullable)
      db.prepare(`UPDATE tickets SET created_by=NULL WHERE created_by=?`).run(u.id);
      db.prepare(`UPDATE tickets SET assignee_id=NULL WHERE assignee_id=?`).run(u.id);
      db.prepare(`UPDATE work_logs SET author_id=NULL WHERE author_id=?`).run(u.id);
      db.prepare(`UPDATE attachments SET uploaded_by=NULL WHERE uploaded_by=?`).run(u.id);
      db.prepare(`UPDATE audit_log SET user_id=NULL WHERE user_id=?`).run(u.id);
      db.prepare(`DELETE FROM users WHERE id=?`).run(u.id);
    })();
    audit(res.locals.user.id, 'user.delete', `${u.user_id} (${u.name})`);
    flash(req, 'success', `User ${u.user_id} deleted.`);
  } catch (e) { flash(req, 'error', 'Could not delete user: ' + e.message); }
  res.redirect('/admin/users');
});

function defaultUserId(role) {
  const prefix = role === 'staff' ? 'ENG' : 'CUST';
  const n = db.prepare(`SELECT COUNT(*) c FROM users WHERE role=?`).get(role).c + 1;
  let id = `${prefix}-${String(1000 + n)}`;
  while (db.prepare(`SELECT 1 FROM users WHERE user_id=?`).get(id)) { n++; id = `${prefix}-${String(1000 + n)}`; }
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

function validateImportRows(rows) {
  if (!rows.length) return { header: [], items: [], error: 'The CSV file is empty.' };
  const header = rows[0].map(h => h.trim().toLowerCase());
  const idx = name => header.indexOf(name);
  if (idx('email') < 0 || idx('name') < 0 || idx('password') < 0 || idx('role') < 0)
    return { header, items: [], error: 'CSV must contain at least: name, password, role, and either email or user_id (see template).' };
  const seenEmails = new Set();
  const seenUserIds = new Set();
  const items = rows.slice(1).map((r, i) => {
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
      companyRow = db.prepare(`SELECT * FROM companies WHERE lower(name)=lower(?)`).get(company);
      if (!companyRow) errors.push('company not found (create it first)');
    }
    if (email && db.prepare(`SELECT 1 FROM users WHERE lower(email)=?`).get(email)) errors.push('email already exists');
    if (userId && db.prepare(`SELECT 1 FROM users WHERE user_id=?`).get(userId)) errors.push('user_id already exists');
    if (email && seenEmails.has(email)) errors.push('duplicate email in file');
    if (userId && seenUserIds.has(userId)) errors.push('duplicate user_id in file');
    if (email) seenEmails.add(email);
    if (userId) seenUserIds.add(userId);
    return { line: i + 2, user_id: userId, email, name, password, role, company,
      is_admin: ['1', 'true', 'yes'].includes(get('is_admin').toLowerCase()),
      active: !['0', 'false', 'no'].includes((get('active') || '1').toLowerCase()),
      companyId: companyRow ? companyRow.id : null, errors };
  });
  return { header, items, error: null };
}

router.get('/users/import', (req, res) => {
  res.render('admin/csv-import', { preview: null, token: null, error: null, result: null });
});

router.post('/users/import', upload.single('csv'), (req, res) => {
  if (!req.file) { cleanupFiles(req.files); flash(req, 'error', 'Please choose a .csv file.'); return res.redirect('/admin/users/import'); }
  try {
    const text = require('fs').readFileSync(req.file.path, 'utf8');
    require('fs').unlinkSync(req.file.path);
    const { items, error } = validateImportRows(parseCSV(text));
    if (error) return res.render('admin/csv-import', { preview: null, token: null, error, result: null });
    const token = crypto.randomBytes(12).toString('hex');
    importCache.set(token, { items, at: Date.now() });
    for (const [k, v] of importCache) if (Date.now() - v.at > 30 * 60 * 1000) importCache.delete(k);
    res.render('admin/csv-import', { preview: items, token, error: null, result: null });
  } catch (e) {
    cleanupFiles([req.file]);
    res.render('admin/csv-import', { preview: null, token: null, error: 'Could not read CSV: ' + e.message, result: null });
  }
});

router.post('/users/import/confirm', (req, res) => {
  const cached = importCache.get(req.body.token);
  if (!cached) { flash(req, 'error', 'Import session expired, please upload the file again.'); return res.redirect('/admin/users/import'); }
  importCache.delete(req.body.token);
  let created = 0; const skipped = [];
  const ins = db.prepare(`INSERT INTO users (user_id,email,password_hash,name,role,is_admin,company_id,active) VALUES (?,?,?,?,?,?,?,?)`);
  for (const it of cached.items) {
    if (it.errors.length) { skipped.push(`Line ${it.line}: ${it.email || '(no email)'} — ${it.errors.join('; ')}`); continue; }
    try {
      ins.run(it.user_id || defaultUserId(it.role), it.email || null, hashPassword(it.password), it.name,
        it.role, it.role === 'staff' && it.is_admin ? 1 : 0, it.companyId, it.active ? 1 : 0);
      created++;
    } catch (e) { skipped.push(`Line ${it.line}: ${e.message}`); }
  }
  audit(res.locals.user.id, 'user.csv_import', `created=${created} skipped=${skipped.length}`);
  res.render('admin/csv-import', {
    preview: null, token: null, error: null,
    result: { created, skipped }
  });
});

// ================= Settings =================
const SETTING_KEYS = ['company_name', 'smtp_host', 'smtp_port', 'smtp_secure', 'smtp_user', 'smtp_pass',
  'smtp_from', 'attachments_dir', 'logo_path'];

router.get('/settings', (req, res) => {
  const settings = {};
  SETTING_KEYS.forEach(k => settings[k] = getSetting(k));
  settings.smtp_pass = settings.smtp_pass ? '••••••••' : '';
  res.render('admin/settings', { settings, smtpReady: transporterConfigured() });
});
router.post('/settings', (req, res) => {
  for (const k of SETTING_KEYS) {
    if (k === 'smtp_pass' && req.body[k] === '••••••••') continue; // keep stored password
    if (req.body[k] !== undefined) setSetting(k, req.body[k].trim());
  }
  audit(res.locals.user.id, 'settings.update', 'system settings changed');
  flash(req, 'success', 'Settings saved.');
  res.redirect('/admin/settings');
});
router.post('/settings/test-smtp', async (req, res) => {
  const to = (req.body.test_to || '').trim();
  if (!to) { flash(req, 'error', 'Enter a recipient address for the test email.'); return res.redirect('/admin/settings'); }
  const r = await sendMail({ to, subject: 'SMTP test — Support Portal', html: '<p>SMTP settings are working. ✅</p>' });
  flash(req, r.ok ? 'success' : 'error', r.ok ? `Test email sent to ${to}.` : 'SMTP failed: ' + r.error);
  res.redirect('/admin/settings');
});
router.post('/settings/test-digest', async (req, res) => {
  const results = await runDigest({ manual: true });
  if (!results.length) flash(req, 'error', 'No digests sent — a project needs at least one recipient email and one open ticket.');
  else flash(req, 'success', `Digest run complete: ${results.map(r => `${r.project} → ${r.recipients} recipient(s) ${r.ok ? '✔' : '✖ ' + r.error}`).join(' | ')}`);
  res.redirect('/admin/settings');
});

// ================= Audit log =================
router.get('/audit', (req, res) => {
  const entries = db.prepare(`
    SELECT a.*, u.name AS user_name FROM audit_log a LEFT JOIN users u ON u.id=a.user_id
    ORDER BY a.id DESC LIMIT 300`).all();
  res.render('admin/audit', { entries, fmtDateTime });
});

module.exports = router;
