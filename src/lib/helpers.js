const crypto = require('crypto');
const db = require('../db');
const config = require('../config');

// ---------- Passwords (scrypt, no native deps) ----------
function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(pw), salt, 64).toString('hex');
  return `scrypt$${salt}$${hash}`;
}
function verifyPassword(pw, stored) {
  try {
    const [, salt, hash] = String(stored).split('$');
    const test = crypto.scryptSync(String(pw), salt, 64).toString('hex');
    return crypto.timingSafeEqual(Buffer.from(hash, 'hex'), Buffer.from(test, 'hex'));
  } catch { return false; }
}

// ---------- Settings ----------
async function getSetting(key, fallback = '') {
  const row = await db.get(`SELECT value FROM settings WHERE key = $1`, [key]);
  return row ? row.value : fallback;
}
async function setSetting(key, value) {
  await db.run(
    `INSERT INTO settings (key, value) VALUES ($1, $2)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
    [key, String(value ?? '')]
  );
}
async function attachmentsDir() {
  return (await getSetting('attachments_dir')) || require('../config').defaultAttachmentsDir;
}

// ---------- Ticket numbering: TKT-YYYY-0001 ----------
async function nextTicketNo() {
  const year = new Date().getFullYear();
  const row = await db.get(
    `INSERT INTO ticket_seq (year, last) VALUES ($1, 1)
     ON CONFLICT (year) DO UPDATE SET last = ticket_seq.last + 1
     RETURNING last`,
    [year]
  );
  return `TKT-${year}-${String(row.last).padStart(4, '0')}`;
}

// ---------- Audit log ----------
async function audit(userId, event, detail = '') {
  await db.run(
    `INSERT INTO audit_log (user_id, event, detail) VALUES ($1, $2, $3)`,
    [userId || null, event, detail]
  );
}

// ---------- CSV ----------
function parseCSV(text) {
  text = String(text).replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const rows = [];
  let row = [], field = '', inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }
        else inQuotes = false;
      } else field += c;
    } else if (c === '"') inQuotes = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n') { row.push(field); field = ''; rows.push(row); row = []; }
    else field += c;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows.filter(r => r.some(c => c.trim() !== ''));
}
function csvCell(v) {
  v = v == null ? '' : String(v);
  return /[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
}
function toCSV(rows) {
  return '\uFEFF' + rows.map(r => r.map(csvCell).join(',')).join('\r\n');
}

// ---------- Formatting ----------
function toDate(s) {
  if (!s) return null;
  if (s instanceof Date) return isNaN(s) ? null : s;
  const d = new Date(String(s).includes('T') ? s : String(s).replace(' ', 'T') + 'Z');
  return isNaN(d) ? null : d;
}
function fmtDateTime(s) {
  if (!s) return '';
  const d = toDate(s);
  if (!d) return String(s);
  return d.toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short', timeZone: config.timeZone });
}
function fmtDate(s) {
  const d = toDate(s || new Date());
  if (!d) return String(s);
  return d.toLocaleDateString('en-GB', { dateStyle: 'medium', timeZone: config.timeZone });
}
function fmtIsoDate(s) {
  const d = toDate(s);
  return d ? d.toISOString().slice(0, 10) : String(s || '').slice(0, 10);
}
function fmtBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1048576).toFixed(1)} MB`;
}
function daysSince(s) {
  const d = toDate(s);
  if (!d) return 0;
  return Math.max(0, Math.floor((Date.now() - d.getTime()) / 86400000));
}
function isImage(mime) { return /^image\//.test(mime || ''); }

module.exports = {
  hashPassword, verifyPassword, getSetting, setSetting, attachmentsDir,
  nextTicketNo, audit, parseCSV, toCSV, csvCell, fmtDateTime, fmtDate, fmtIsoDate, fmtBytes, daysSince, isImage
};
