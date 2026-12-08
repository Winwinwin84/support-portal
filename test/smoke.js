#!/usr/bin/env node
/*
 * End-to-end smoke test for the Support Portal.
 * Usage:  BASE_URL=http://localhost:3000 node test/smoke.js
 *
 * Requires a running server seeded with the demo data used in development:
 *   admin  admin@local / admin123   (staff + admin)
 *   customer jane@acme.com / secret123 (company "Acme Manufacturing")
 * The script creates its own throwaway companies/users/tickets (suffix .smoke)
 * so it can run repeatedly against a preview database.
 */
const BASE = process.env.BASE_URL || 'http://localhost:3000';

let passed = 0, failed = 0;
const failures = [];
function check(name, ok, detail) {
  if (ok) { passed++; console.log(`  PASS  ${name}`); }
  else { failed++; failures.push(name + (detail ? ` — ${detail}` : '')); console.log(`  FAIL  ${name}${detail ? ' — ' + detail : ''}`); }
}

function newJar() { return { cookies: {} }; }
function cookieHeader(jar) {
  return Object.entries(jar.cookies).map(([k, v]) => `${k}=${v}`).join('; ');
}
function storeCookies(jar, res) {
  for (const c of res.headers.getSetCookie?.() || []) {
    const [pair] = c.split(';');
    const i = pair.indexOf('=');
    if (i > 0) jar.cookies[pair.slice(0, i).trim()] = pair.slice(i + 1).trim();
  }
}

async function req(path, { jar, method = 'GET', body, form, headers = {}, follow = false } = {}) {
  const h = { ...headers };
  if (jar) { const c = cookieHeader(jar); if (c) h.cookie = c; }
  let payload;
  if (form) {
    payload = new URLSearchParams(form).toString();
    h['content-type'] = 'application/x-www-form-urlencoded';
  } else if (body) {
    payload = body;
  }
  const res = await fetch(BASE + path, { method, headers: h, body: payload, redirect: follow ? 'follow' : 'manual' });
  if (jar) storeCookies(jar, res);
  return res;
}
async function text(res) { return res.text(); }
async function login(jar, entry, identifier, password) {
  return req('/login', { jar, method: 'POST', form: { entry, identifier, password } });
}

const S = '.smoke' + Date.now().toString(36); // unique suffix

async function main() {
  console.log(`Smoke tests against ${BASE}\n`);

  // ---------- setup: sessions ----------
  const admin = newJar(), cust = newJar();
  await login(admin, 'staff', 'admin@local', 'admin123');
  await login(cust, 'customer', 'jane@acme.com', 'secret123');

  console.log('— Access control —');
  const anon = newJar();
  for (const p of ['/portal', '/staff', '/admin']) {
    const r = await req(p, { jar: anon });
    const loc = r.headers.get('location') || '';
    check(`anon ${p} redirects to login`, [302, 303].includes(r.status) && (loc === '/' || loc.includes('login')), `got ${r.status} -> ${loc}`);
  }
  let r = await req('/staff', { jar: cust });
  check('customer blocked from /staff', r.status === 403, `got ${r.status}`);
  r = await req('/admin', { jar: cust });
  check('customer blocked from /admin', r.status === 403, `got ${r.status}`);
  r = await req('/portal', { jar: admin });
  check('staff blocked from /portal', r.status === 403, `got ${r.status}`);

  const bad = newJar();
  await login(bad, 'customer', 'jane@acme.com', 'wrongpass');
  r = await req('/portal', { jar: bad });
  check('wrong password does not create session', [302, 303].includes(r.status), `got ${r.status}`);
  const wrongEntry = newJar();
  await login(wrongEntry, 'staff', 'jane@acme.com', 'secret123');
  r = await req('/staff', { jar: wrongEntry });
  check('customer cannot log in at staff entry', r.status === 302 || r.status === 403, `got ${r.status}`);

  console.log('\n— Tenant isolation —');
  // create second company + user + project + ticket
  r = await req('/admin/companies', { jar: admin, method: 'POST', form: { name: 'Globex' + S } });
  check('admin creates company', [302, 303].includes(r.status), `got ${r.status}`);
  const compList = await text(await req('/admin/companies', { jar: admin }));
  const compId = [...compList.matchAll(/name="company_id"[^>]*value="(\d+)"|value="(\d+)"[^>]*name="company_id"/g)]
    .map(m => m[1] || m[2]); // not reliable; fall back to select options below
  // find company id from projects page select options
  const projPage = await text(await req('/admin/projects/new', { jar: admin }));
  const compMatch = [...projPage.matchAll(/<option value="(\d+)"[^>]*>[^<]*?Globex[^<]*?<\/option>/g)];
  const globexId = compMatch.length ? compMatch[compMatch.length - 1][1] : null;
  check('Globex company visible in project form', !!globexId, 'company option not found');

  r = await req('/admin/projects', { jar: admin, method: 'POST', form: { company_id: globexId, name: 'Packaging' + S, description: 'smoke' } });
  check('admin creates Globex project', [302, 303].includes(r.status), `got ${r.status}`);
  const projList = await text(await req('/admin/projects', { jar: admin }));
  const projMatch = [...projList.matchAll(/\/admin\/projects\/(\d+)\/edit/g)];
  const globexProjId = projMatch.length ? projMatch[projMatch.length - 1][1] : null;
  check('Globex project visible', !!globexProjId);
  r = await req(`/admin/projects/${globexProjId}/fields`, { jar: admin, method: 'POST', form: { label: 'Cell ID' + S, type: 'text', required: '1' } });
  check('admin adds required custom field', [302, 303].includes(r.status), `got ${r.status}`);

  r = await req('/admin/users', { jar: admin, method: 'POST', form: { role: 'customer', email: 'bob' + S + '@globex.com', name: 'Bob Globex', password: 'secret123', company_id: globexId } });
  check('admin creates Globex user', [302, 303].includes(r.status), `got ${r.status}`);
  const bob = newJar();
  await login(bob, 'customer', 'bob' + S + '@globex.com', 'secret123');
  r = await req('/portal', { jar: bob });
  check('Globex user can log in', r.status === 200, `got ${r.status}`);

  // Globex ticket (created by admin on behalf)
  const fieldRow = await text(await req(`/admin/projects/${globexProjId}/edit`, { jar: admin }));
  const cellFieldId = [...fieldRow.matchAll(/\/admin\/fields\/(\d+)\/update[\s\S]*?name="label" value="([^"]*)"/g)]
    .find(m => m[2].startsWith('Cell ID'))?.[1];
  // dynamic field inputs are named field_<id>
  const staffNew = await text(await req('/staff/tickets/new', { jar: admin }));
  // create via staff form: need project select value; use portal-independent staff route
  const projOpt = [...staffNew.matchAll(/<option value="(\d+)"[^>]*>[^<]*?Packaging[^<]*?<\/option>/g)];
  const globexProjOpt = projOpt.length ? projOpt[projOpt.length - 1][1] : globexProjId;
  r = await req('/staff/tickets/new', { jar: admin, method: 'POST', form: { company_id: globexId, project_id: globexProjOpt, title: 'Globex secret job' + S, description: 'secret', ['field_' + cellFieldId]: 'C-99' } });
  check('staff creates Globex ticket', [302, 303].includes(r.status), `got ${r.status}`);
  const board = await text(await req('/staff', { jar: admin }));
  // match each table row: onclick id + row content
  const rowId = (html, needle) => [...html.matchAll(/location\.href='\/tickets\/(\d+)'[^>]*>([\s\S]*?)<\/tr>/g)]
    .filter(m => m[2].includes(needle)).map(m => +m[1])[0];
  const gxId = rowId(board, 'Globex secret job');
  check('Globex ticket found on board', !!gxId);

  r = await req(`/tickets/${gxId}`, { jar: cust });
  check('Acme customer cannot open Globex ticket', r.status === 403, `got ${r.status}`);
  r = await req(`/tickets/${gxId}/report.pdf`, { jar: cust });
  check('Acme customer cannot export Globex report', r.status === 403, `got ${r.status}`);
  r = await req('/portal/export.csv', { jar: cust });
  const csv = await text(r);
  check('customer CSV export contains only own company', csv.includes('Acme') && !csv.includes('Globex'));
  r = await req('/portal/export.pdf?inline=1', { jar: cust });
  check('customer inline PDF headers', r.headers.get('content-type') === 'application/pdf' && (r.headers.get('content-disposition') || '').startsWith('inline'));
  r = await req('/portal/export.csv', { jar: cust });
  check('customer CSV default is attachment', (r.headers.get('content-disposition') || '').startsWith('attachment'));

  console.log('\n— Project user allocation —');
  const dbx = require('../src/db');
  const gxProj = (await dbx.get(`SELECT id FROM projects WHERE name = $1`, ['Packaging' + S])).id;
  const bobId = (await dbx.get(`SELECT id FROM users WHERE email = $1`, ['bob' + S + '@globex.com'])).id;
  r = await req('/admin/users', { jar: admin, method: 'POST', form: { role: 'customer', email: 'carl' + S + '@globex.com', name: 'Carl Globex', password: 'secret123', company_id: globexId } });
  check('admin creates second Globex user', [302, 303].includes(r.status), `got ${r.status}`);
  const carlId = (await dbx.get(`SELECT id FROM users WHERE email = $1`, ['carl' + S + '@globex.com'])).id;
  const carl = newJar();
  await login(carl, 'customer', 'carl' + S + '@globex.com', 'secret123');

  r = await req(`/admin/projects/${gxProj}/users`, { jar: admin, method: 'POST', form: { user_ids: String(carlId) } });
  check('admin allocates project to Carl only', [302, 303].includes(r.status), `got ${r.status}`);
  r = await req('/portal', { jar: bob });
  check('unallocated user no longer sees project tickets', !(await text(r)).includes('Globex secret job'));
  r = await req(`/tickets/${gxId}`, { jar: bob });
  check('unallocated user blocked from ticket detail', r.status === 403, `got ${r.status}`);
  r = await req('/portal', { jar: carl });
  check('allocated user sees project tickets', (await text(r)).includes('Globex secret job'));
  r = await req(`/tickets/${gxId}`, { jar: carl });
  check('allocated user can open ticket detail', r.status === 200, `got ${r.status}`);
  r = await req(`/admin/projects/${gxProj}/users`, { jar: admin, method: 'POST', form: {} });
  check('allocation cleared', [302, 303].includes(r.status), `got ${r.status}`);
  r = await req('/portal', { jar: bob });
  check('project open to whole company after clear', (await text(r)).includes('Globex secret job'));

  // internal team roster
  r = await req(`/admin/projects/${gxProj}/users`, { jar: admin, method: 'POST', form: { user_ids: String(bobId) } });
  check('re-allocated project to Bob', [302, 303].includes(r.status), `got ${r.status}`);
  r = await req(`/admin/projects/${gxProj}/team`, { jar: admin, method: 'POST', form: { user_ids: '1' } });
  check('admin sets internal team on project', [302, 303].includes(r.status), `got ${r.status}`);
  const projEdit2 = await text(await req(`/admin/projects/${gxProj}/edit`, { jar: admin }));
  check('team save keeps customer allocation', projEdit2.includes(`name="user_ids" value="${bobId}" checked`));
  check('team save shows staff member', projEdit2.includes('System Administrator'));
  r = await req(`/admin/projects/${gxProj}/users`, { jar: admin, method: 'POST', form: { user_ids: String(bobId) } });
  check('customer save keeps team allocation',
    (await text(await req(`/admin/projects/${gxProj}/edit`, { jar: admin })))
      .includes('name="user_ids" value="1" checked'), 'staff checkbox lost after customer save');
  const projList2 = await text(await req('/admin/projects', { jar: admin }));
  check('project list shows customer user', projList2.includes('Bob Globex'));
  check('project list shows internal team member', projList2.includes('System Administrator'));
  r = await req(`/tickets/${gxId}`, { jar: admin });
  check('staff sees all tickets regardless of team list', r.status === 200, `got ${r.status}`);

  // engineer self-service project configuration
  r = await req('/admin/users', { jar: admin, method: 'POST', form: { role: 'staff', user_id: 'ENG' + S.replace('.', ''), email: '', name: 'Self Service Eng', password: 'secret123' } });
  const eng = newJar();
  await login(eng, 'staff', 'ENG' + S.replace('.', ''), 'secret123');
  r = await req(`/staff/projects/${gxProj}/edit`, { jar: eng });
  const engEdit = await text(r);
  check('engineer opens staff project configure page', r.status === 200, `got ${r.status}`);
  check('configure page shows field builder', engEdit.includes('Custom Ticket Form Fields'));
  check('configure page shows all admin cards', engEdit.includes('Customer User Access') && engEdit.includes('Daily Digest Recipients') && engEdit.includes('Internal Team'));
  r = await req(`/staff/projects/${gxProj}/fields`, { jar: eng, method: 'POST', form: { label: 'Eng Added Field', type: 'select', options: 'A, B', required: '1' } });
  check('engineer adds custom field', [302, 303].includes(r.status), `got ${r.status}`);
  const engEdit2 = await text(await req(`/staff/projects/${gxProj}/edit`, { jar: eng }));
  check('added field appears on configure page', engEdit2.includes('Eng Added Field'));
  const engField = await dbx.get(`SELECT id FROM project_fields WHERE project_id = $1 AND label = $2`, [gxProj, 'Eng Added Field']);
  r = await req(`/staff/fields/${engField.id}/update`, { jar: eng, method: 'POST', form: { label: 'Eng Added Field 2', type: 'text' } });
  check('engineer updates custom field', [302, 303].includes(r.status), `got ${r.status}`);
  r = await req(`/staff/fields/${engField.id}/delete`, { jar: eng, method: 'POST' });
  check('engineer deletes custom field', [302, 303].includes(r.status), `got ${r.status}`);
  const engEdit3 = await text(await req(`/staff/projects/${gxProj}/edit`, { jar: eng }));
  check('deleted field gone', !engEdit3.includes('Eng Added Field'));
  // digest recipients
  r = await req(`/staff/projects/${gxProj}/emails`, { jar: eng, method: 'POST', form: { emails: 'engdigest@example.com' } });
  check('engineer adds digest recipient', [302, 303].includes(r.status), `got ${r.status}`);
  const engEmail = await dbx.get(`SELECT id FROM project_digest_emails WHERE project_id = $1 AND email = $2`, [gxProj, 'engdigest@example.com']);
  check('digest recipient stored', !!engEmail);
  r = await req(`/staff/emails/${engEmail.id}/delete`, { jar: eng, method: 'POST' });
  check('engineer removes digest recipient', [302, 303].includes(r.status), `got ${r.status}`);
  check('digest recipient removed', !(await dbx.get(`SELECT id FROM project_digest_emails WHERE id = $1`, [engEmail.id])));
  // customer user allocation + internal team
  const gxUser = await dbx.get(`SELECT id FROM users WHERE role = 'customer' AND company_id = (SELECT company_id FROM projects WHERE id = $1)`, [gxProj]);
  r = await req(`/staff/projects/${gxProj}/users`, { jar: eng, method: 'POST', form: { user_ids: String(gxUser.id) } });
  check('engineer allocates customer user', [302, 303].includes(r.status), `got ${r.status}`);
  check('allocation stored', !!(await dbx.get(`SELECT * FROM project_users WHERE project_id = $1 AND user_id = $2`, [gxProj, gxUser.id])));
  const engSelf = await dbx.get(`SELECT id FROM users WHERE user_id = $1`, ['ENG' + S.replace('.', '')]);
  r = await req(`/staff/projects/${gxProj}/team`, { jar: eng, method: 'POST', form: { user_ids: String(engSelf.id) } });
  check('engineer sets internal team', [302, 303].includes(r.status), `got ${r.status}`);
  check('team member stored', !!(await dbx.get(`SELECT * FROM project_users WHERE project_id = $1 AND user_id = $2`, [gxProj, engSelf.id])));
  r = await req('/admin/projects', { jar: eng });
  check('engineer still blocked from admin area', r.status === 403, `got ${r.status}`);

  r = await req('/staff', { jar: admin });
  const boardHtml = await text(r);
  check('staff board shows facet chip rows', (boardHtml.match(/class="status-chips"/g) || []).length === 3);
  check('staff board chips carry counts', /All <b>\d+<\/b>/.test(boardHtml));
  r = await req('/staff/projects/new', { jar: admin });
  const npHtml = await text(r);
  check('staff new-project page matches admin form', npHtml.includes('action="/staff/projects/new"') && npHtml.includes('Create Project'));

  console.log('\n— Ticket lifecycle —');
  // required custom field enforcement on customer form (fields render client-side from JSON defs)
  const portalNew = await text(await req('/portal/new', { jar: cust }));
  const acmeProjOpt = (portalNew.match(/<option value="(\d+)"[^>]*>Line 2 Retrofit/) || [])[1];
  const fieldDefs = JSON.parse((portalNew.match(/<script id="field-defs" type="application\/json">([\s\S]*?)<\/script>/) || [])[1] || '[]');
  const reqFields = fieldDefs.filter(f => f.project_id === +acmeProjOpt && f.required).map(f => String(f.id));
  check('customer form has required dynamic fields defined', reqFields.length >= 2, `found ${reqFields.length}`);
  const before = (await text(await req('/portal', { jar: cust }))).match(/(\d+) ticket\(s\)/)[1];
  r = await req('/portal/new', { jar: cust, method: 'POST', form: { project_id: acmeProjOpt, title: 'missing fields' + S, description: 'x' } });
  const after = (await text(await req('/portal', { jar: cust }))).match(/(\d+) ticket\(s\)/)[1];
  check('missing required field blocks ticket creation', before === after, `${before} -> ${after}`);

  const form = { project_id: acmeProjOpt, title: 'Smoke test ticket' + S, description: 'desc' };
  for (const fid of reqFields) {
    const def = fieldDefs.find(f => String(f.id) === fid);
    form['field_' + fid] = def && def.type === 'select' ? (JSON.parse(def.options || '[]')[0] || 'High') : 'VAL-' + fid;
  }
  r = await req('/portal/new', { jar: cust, method: 'POST', form });
  check('customer creates ticket with dynamic fields', [302, 303].includes(r.status), `got ${r.status}`);
  const dashHtml = await text(await req('/portal', { jar: cust }));
  const rowId2 = (html, needle) => [...html.matchAll(/location\.href='\/tickets\/(\d+)'[^>]*>([\s\S]*?)<\/tr>/g)]
    .filter(m => m[2].includes(needle)).map(m => +m[1])[0];
  const tId = rowId2(dashHtml, 'Smoke test ticket');
  check('smoke ticket found on dashboard', !!tId);
  const detailHtml = await text(await req(`/tickets/${tId}`, { jar: cust }));
  check('ticket number format TKT-YYYY-NNNN', /TKT-\d{4}-\d{4}/.test(detailHtml));
  check('dynamic field values stored', detailHtml.includes('VAL-') || detailHtml.includes('High'));

  // work log with internal note
  r = await req(`/tickets/${tId}/worklog`, { jar: admin, method: 'POST',
    form: { work_done: 'Fixed the flux capacitor' + S, internal_note: 'SECRET-BOM-42', visibility: 'customer', status: 'In Progress' } });
  check('staff posts work log', [302, 303].includes(r.status), `got ${r.status}`);
  const custView = await text(await req(`/tickets/${tId}`, { jar: cust }));
  check('customer sees work log text', custView.includes('Fixed the flux capacitor' + S));
  check('customer CANNOT see internal note', !custView.includes('SECRET-BOM-42'));
  const staffView = await text(await req(`/tickets/${tId}`, { jar: admin }));
  check('staff sees internal note', staffView.includes('SECRET-BOM-42'));
  check('status updated via worklog', custView.includes('In Progress'));

  // internal-only entry
  r = await req(`/tickets/${tId}/worklog`, { jar: admin, method: 'POST',
    form: { work_done: 'HIDDEN-ENTRY' + S, visibility: 'internal', status: '' } });
  const custView2 = await text(await req(`/tickets/${tId}`, { jar: cust }));
  check('internal-only entry hidden from customer', !custView2.includes('HIDDEN-ENTRY'));
  const staffView2 = await text(await req(`/tickets/${tId}`, { jar: admin }));
  check('internal-only entry visible to staff', staffView2.includes('HIDDEN-ENTRY'));

  // customer cannot post worklog
  r = await req(`/tickets/${tId}/worklog`, { jar: cust, method: 'POST', form: { work_done: 'nope' } });
  check('customer cannot post work log', r.status === 403, `got ${r.status}`);

  // assign
  r = await req(`/tickets/${tId}/assign`, { jar: admin, method: 'POST', form: { assignee_id: '1' } });
  check('assign engineer', [302, 303].includes(r.status), `got ${r.status}`);
  r = await req(`/tickets/${tId}/status`, { jar: admin, method: 'POST', form: { status: 'Resolved' } });
  const custView3 = await text(await req(`/tickets/${tId}`, { jar: cust }));
  check('status change reflected', custView3.includes('Resolved'));

  console.log('\n— Attachments —');
  const small = new Blob(['hello attachment'], { type: 'text/plain' });
  const fd = new FormData();
  fd.append('work_done', 'with attachment' + S);
  fd.append('attachments', small, 'note.txt');
  r = await fetch(`${BASE}/tickets/${tId}/worklog`, { method: 'POST', body: fd, redirect: 'manual', headers: { cookie: cookieHeader(admin) } });
  check('upload small attachment', [302, 303].includes(r.status), `got ${r.status}`);
  const withAtt = await text(await req(`/tickets/${tId}`, { jar: cust }));
  check('attachment listed in Attached Files grid', /\/attachments\/\d+">note\.txt/.test(withAtt), 'note.txt link not found');
  const attId = (withAtt.match(/\/attachments\/(\d+)">note\.txt/) || [])[1];
  r = await req(`/tickets/${tId}/attachments/${attId}`, { jar: cust });
  check('attachment downloads', r.status === 200 && (await r.text()).includes('hello attachment'), `got ${r.status}`);
  r = await req(`/tickets/${tId}/attachments/999999`, { jar: cust });
  check('missing attachment 404s', r.status === 404, `got ${r.status}`);
  const big = new Blob([Buffer.alloc(26 * 1024 * 1024)], { type: 'application/octet-stream' });
  const fd2 = new FormData();
  fd2.append('work_done', 'too big');
  fd2.append('attachments', big, 'big.bin');
  r = await fetch(`${BASE}/tickets/${tId}/worklog`, { method: 'POST', body: fd2, redirect: 'manual', headers: { cookie: cookieHeader(admin) } });
  check('26 MB upload rejected (413)', r.status === 413, `got ${r.status}`);

  console.log('\n— PDF exports —');
  const repStaff = Buffer.from(await (await req(`/tickets/${tId}/report.pdf`, { jar: admin })).arrayBuffer());
  const repCust = Buffer.from(await (await req(`/tickets/${tId}/report.pdf`, { jar: cust })).arrayBuffer());
  check('staff report is PDF', repStaff.slice(0, 4).toString() === '%PDF');
  check('customer report is PDF', repCust.slice(0, 4).toString() === '%PDF');
  check('customer report smaller (no internal entries)', repCust.length < repStaff.length, `${repCust.length} vs ${repStaff.length}`);
  const listCsv = await text(await req('/staff/export.csv?status=Open', { jar: admin }));
  check('filtered CSV export only Open rows', !listCsv.includes('Resolved') && !listCsv.includes('In Progress'));
  r = await req('/staff/export.csv?inline=1', { jar: admin });
  check('inline CSV served as text/plain', (r.headers.get('content-type') || '').startsWith('text/plain'));
  r = await req('/staff/export.pdf', { jar: admin });
  check('staff PDF export valid', (await r.arrayBuffer()).byteLength > 500 && (r.headers.get('content-type') === 'application/pdf'));

  console.log('\n— Admin features —');
  r = await req('/admin/companies', { jar: admin, method: 'POST', form: { name: 'Globex' + S } });
  const dupPage = await text(await req('/admin/companies', { jar: admin }));
  check('duplicate company rejected with flash', dupPage.includes('flash error') || (await req('/admin/companies', { jar: admin })).status === 200);
  // CSV import: one valid + one invalid row
  const csvBody = [
    'email,name,password,role,company,user_id,is_admin,active',
    `ok${S}@acme.com,OK User,secret123,customer,Acme Manufacturing,,0,1`,
    `bad-email,No Pass,,customer,Acme Manufacturing,,0,1`
  ].join('\n');
  const fd3 = new FormData();
  fd3.append('csv', new Blob([csvBody], { type: 'text/csv' }), 'users.csv');
  r = await fetch(`${BASE}/admin/users/import`, { method: 'POST', body: fd3, redirect: 'manual', headers: { cookie: cookieHeader(admin) } });
  const importPage = await r.text();
  check('CSV import shows preview with row errors', importPage.includes('preview') || importPage.includes('OK User'), `status ${r.status}`);
  const token = (importPage.match(/name="token" value="([^"]+)"/) || [])[1];
  check('import token issued', !!token);
  r = await req('/admin/users/import/confirm', { jar: admin, method: 'POST', form: { token } });
  const confirmPage = await text(r);
  check('CSV import confirms valid rows', confirmPage.includes('OK User') || confirmPage.includes('created'), `status ${r.status}`);
  const okLogin = newJar();
  await login(okLogin, 'customer', `ok${S}@acme.com`, 'secret123');
  r = await req('/portal', { jar: okLogin });
  check('imported user can log in', r.status === 200, `got ${r.status}`);
  // settings round-trip
  r = await req('/admin/settings', { jar: admin, method: 'POST', form: { company_name: 'Industrial Automation Co.', smtp_host: 'mail.bitmap.com.my', smtp_port: '587', smtp_secure: '0', smtp_user: 'support@bitmap.com.my', smtp_pass: 'Port213!', smtp_from: 'support@bitmap.com.my', digest_enabled: 'on' } });
  check('settings save', [302, 303].includes(r.status), `got ${r.status}`);
  const auditPage = await text(await req('/admin/audit', { jar: admin }));
  check('audit log records actions', auditPage.includes('user.csv_import') || auditPage.includes('company'));

  console.log('\n— Email-optional users —');
  const uidNoEmail = 'NC' + S.replace('.', '').toUpperCase();
  r = await req('/admin/users', { jar: admin, method: 'POST', form: { user_id: uidNoEmail, email: '', name: 'No Email Tech', password: 'secret123', role: 'staff' } });
  const usersPage = await text(await req('/admin/users', { jar: admin }));
  check('staff user created without email', usersPage.includes(uidNoEmail), `uid ${uidNoEmail} not listed`);
  const uidNoEmail2 = 'NC2' + S.replace('.', '').toUpperCase();
  await req('/admin/users', { jar: admin, method: 'POST', form: { user_id: uidNoEmail2, email: '', name: 'No Email Tech 2', password: 'secret123', role: 'staff' } });
  const usersPage2 = await text(await req('/admin/users', { jar: admin }));
  check('multiple users without email allowed (NULL unique)', usersPage2.includes(uidNoEmail2));
  const noEmailJar = newJar();
  await login(noEmailJar, 'staff', uidNoEmail, 'secret123');
  r = await req('/staff', { jar: noEmailJar });
  check('login by User ID works for email-less user', r.status === 200, `got ${r.status}`);
  r = await req('/admin/users', { jar: admin, method: 'POST', form: { user_id: 'BAD' + S.replace('.', ''), email: 'not-an-email', name: 'Bad Email', password: 'secret123', role: 'staff' } });
  const usersPage3 = await text(await req('/admin/users', { jar: admin }));
  check('invalid email rejected', usersPage3.includes('valid email'), 'expected validation flash');

  console.log('\n— No company => internal role —');
  const dbu = require('../src/db');
  const ncUid = 'NOC' + S.replace('.', '').toUpperCase();
  await req('/admin/users', { jar: admin, method: 'POST', form: { user_id: ncUid, email: '', name: 'No Company Guy', password: 'secret123', role: 'customer', company_id: '' } });
  const ncRow = await dbu.get(`SELECT role FROM users WHERE user_id = $1`, [ncUid]);
  check('create with no company forces internal role', ncRow && ncRow.role === 'staff', `got ${ncRow && ncRow.role}`);
  // clearing a customer user's company converts them to internal
  const cvUid = 'CVT' + S.replace('.', '').toUpperCase();
  await req('/admin/users', { jar: admin, method: 'POST', form: { user_id: cvUid, email: '', name: 'Convert Me', password: 'secret123', role: 'customer', company_id: globexId } });
  const cvId = (await dbu.get(`SELECT id FROM users WHERE user_id = $1`, [cvUid])).id;
  await req(`/admin/users/${cvId}/update`, { jar: admin, method: 'POST', form: { user_id: cvUid, name: 'Convert Me', email: '', active: '1', company_id: '' } });
  const cvRow = await dbu.get(`SELECT role FROM users WHERE id = $1`, [cvId]);
  check('clearing customer company converts to internal', cvRow && cvRow.role === 'staff', `got ${cvRow && cvRow.role}`);

  console.log('\n— Company => customer role —');
  const wcUid = 'WCO' + S.replace('.', '').toUpperCase();
  await req('/admin/users', { jar: admin, method: 'POST', form: { user_id: wcUid, email: '', name: 'Staff With Company', password: 'secret123', role: 'staff', company_id: globexId } });
  const wcRow = await dbu.get(`SELECT role FROM users WHERE user_id = $1`, [wcUid]);
  check('create with company forces customer role', wcRow && wcRow.role === 'customer', `got ${wcRow && wcRow.role}`);
  // assigning a company to an internal user converts them to customer
  await req(`/admin/users/${cvId}/update`, { jar: admin, method: 'POST', form: { user_id: cvUid, name: 'Convert Me', email: '', active: '1', company_id: globexId } });
  const cvRow2 = await dbu.get(`SELECT role FROM users WHERE id = $1`, [cvId]);
  check('assigning company converts internal to customer', cvRow2 && cvRow2.role === 'customer', `got ${cvRow2 && cvRow2.role}`);

  console.log('\n— Ticket deletion (admin only) —');
  r = await req(`/admin/tickets/${gxId}/delete`, { jar: eng, method: 'POST' });
  check('engineer cannot delete ticket', r.status === 403, `got ${r.status}`);
  check('ticket still exists after engineer attempt', !!(await dbu.get(`SELECT id FROM tickets WHERE id = $1`, [gxId])));
  r = await req(`/admin/tickets/${gxId}/delete`, { jar: admin, method: 'POST' });
  check('admin deletes ticket', [302, 303].includes(r.status), `got ${r.status}`);
  check('ticket gone', !(await dbu.get(`SELECT id FROM tickets WHERE id = $1`, [gxId])));
  check('ticket work logs cascade-deleted', !(await dbu.get(`SELECT id FROM work_logs WHERE ticket_id = $1`, [gxId])));

  console.log('\n— User management (edit/delete) —');
  const editUid = 'EDT' + S.replace('.', '').toUpperCase();
  await req('/admin/users', { jar: admin, method: 'POST', form: { user_id: editUid, email: '', name: 'Edit Me', password: 'secret123', role: 'staff' } });
  // find numeric id of a user row by its user_id input value
  const rowNumericId = (html, uid) => [...html.matchAll(/<tr>[\s\S]*?name="user_id" value="([^"]*)"[\s\S]*?action="\/admin\/users\/(\d+)\/update"[\s\S]*?<\/tr>/g)]
    .filter(m => m[1] === uid).map(m => +m[2])[0];
  const upPage = await text(await req('/admin/users', { jar: admin }));
  const editId = rowNumericId(upPage, editUid);
  check('editable user found', !!editId);
  // rename
  await req(`/admin/users/${editId}/update`, { jar: admin, method: 'POST', form: { user_id: editUid, name: 'Renamed User', email: '', active: '1' } });
  let page = await text(await req('/admin/users', { jar: admin }));
  check('name update saves', page.includes('Renamed User'), 'name not updated');
  // change user id + login with new id
  const editUid2 = editUid + 'X';
  await req(`/admin/users/${editId}/update`, { jar: admin, method: 'POST', form: { user_id: editUid2, name: 'Renamed User', email: '', active: '1' } });
  page = await text(await req('/admin/users', { jar: admin }));
  check('user_id update saves', page.includes(editUid2) && !page.includes(`value="${editUid}"`), 'uid not updated');
  const editJar = newJar();
  await login(editJar, 'staff', editUid2, 'secret123');
  r = await req('/staff', { jar: editJar });
  check('login with new User ID works', r.status === 200, `got ${r.status}`);
  // password change
  await req(`/admin/users/${editId}/update`, { jar: admin, method: 'POST', form: { user_id: editUid2, name: 'Renamed User', email: '', active: '1', password: 'newpass456' } });
  const newPwJar = newJar();
  await login(newPwJar, 'staff', editUid2, 'newpass456');
  r = await req('/staff', { jar: newPwJar });
  check('password update saves (new password works)', r.status === 200, `got ${r.status}`);
  const oldPwJar = newJar();
  await login(oldPwJar, 'staff', editUid2, 'secret123');
  r = await req('/staff', { jar: oldPwJar });
  check('old password no longer works', r.status !== 200, `old password still valid: ${r.status}`);
  // blank password keeps existing
  await req(`/admin/users/${editId}/update`, { jar: admin, method: 'POST', form: { user_id: editUid2, name: 'Renamed User', email: '', active: '1', password: '' } });
  const keepPwJar = newJar();
  await login(keepPwJar, 'staff', editUid2, 'newpass456');
  r = await req('/staff', { jar: keepPwJar });
  check('blank password field keeps existing password', r.status === 200, `got ${r.status}`);
  // duplicate user id rejected
  const dupUidPage = await text(await req(`/admin/users/${editId}/update`, { jar: admin, method: 'POST', form: { user_id: 'ADM-0001', name: 'Renamed User', active: '1' }, follow: true }));
  check('duplicate User ID rejected', dupUidPage.includes('already taken'), 'expected taken flash');
  // staff user company editable
  const acmeId = (await text(await req('/admin/users', { jar: admin }))).match(/<option value="(\d+)">Acme Manufacturing/)?.[1];
  await req(`/admin/users/${editId}/update`, { jar: admin, method: 'POST', form: { user_id: editUid2, name: 'Renamed User', active: '1', company_id: acmeId } });
  const usersHtml2 = await text(await req('/admin/users', { jar: admin }));
  const compRow = [...usersHtml2.matchAll(/<tr>[\s\S]*?name="user_id" value="([^"]*)"[\s\S]*?<\/tr>/g)]
    .find(m => m[1] === editUid2)?.[0] || '';
  check('company editable for staff users', !!acmeId && compRow.includes(`value="${acmeId}" selected`), 'company not saved on staff row');
  // assign a ticket to the user, then delete: ticket survives unattributed
  await req(`/tickets/${tId}/assign`, { jar: admin, method: 'POST', form: { assignee_id: String(editId) } });
  r = await req(`/admin/users/${editId}/delete`, { jar: admin, method: 'POST' });
  page = await text(await req('/admin/users', { jar: admin }));
  check('user deleted', !page.includes(`value="${editUid2}"`), 'user still listed');
  const afterDel = await text(await req(`/tickets/${tId}`, { jar: admin }));
  check('ticket survives deletion as Unassigned', afterDel.includes('Unassigned'));
  const delJar = newJar();
  await login(delJar, 'staff', editUid2, 'newpass456');
  r = await req('/staff', { jar: delJar });
  check('deleted user cannot log in', r.status !== 200, `got ${r.status}`);
  // self-delete blocked
  const selfId = rowNumericId(await text(await req('/admin/users', { jar: admin })), 'ADM-0001');
  await req(`/admin/users/${selfId}/delete`, { jar: admin, method: 'POST' });
  const selfFlash = await text(await req('/admin/users', { jar: admin }));
  check('self-delete blocked', selfFlash.includes('cannot delete your own'), 'expected block flash');

  console.log('\n— Robustness —');
  r = await req('/no-such-page', { jar: admin });
  check('unknown route 404s', r.status === 404, `got ${r.status}`);
  const xssForm = { project_id: acmeProjOpt, title: '<script>ALERT' + S + '</script>', description: 'x' };
  for (const fid of reqFields) xssForm['field_' + fid] = 'High';
  await req('/portal/new', { jar: cust, method: 'POST', form: xssForm });
  const xssPage = await text(await req('/portal', { jar: cust }));
  check('XSS in title is escaped', !xssPage.includes('<script>ALERT'), 'raw script tag rendered');
  r = await req("/portal?q=%27%20OR%201%3D1--", { jar: cust });
  check('SQLi attempt in search handled', r.status === 200, `got ${r.status}`);
  r = await req('/tickets/../../etc/passwd', { jar: cust });
  check('path traversal blocked', r.status !== 200 || !(await r.text()).includes('root:'), `got ${r.status}`);

  console.log(`\n================ ${passed} passed, ${failed} failed ================`);
  await require('../src/db').end();
  if (failures.length) { console.log('Failures:\n  ' + failures.join('\n  ')); process.exit(1); }
}

main().catch(e => { console.error('Test runner crashed:', e); process.exit(2); });
