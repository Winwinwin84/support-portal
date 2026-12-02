const crypto = require('crypto');
const db = require('../db');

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
function getSetting(key, fallback = '') {
  const row = db.prepare(`SELECT value FROM settings WHERE key=?`).get(key);
  return row ? row.value : fallback;
}
function setSetting(key, value) {
  db.prepare(`INSERT INTO settings (key,value) VALUES (?,?)
              ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(key, String(value ?? ''));
}
function attachmentsDir() {
  return getSetting('attachments_dir') || require('../config').defaultAttachmentsDir;
}

// ---------- Ticket numbering: TKT-YYYY-0001 ----------
function nextTicketNo() {
  const year = new Date().getFullYear();
  db.prepare(`INSERT INTO ticket_seq (year,last) VALUES (?,1)
              ON CONFLICT(year) DO UPDATE SET last = last + 1`).run(year);
  const { last } = db.prepare(`SELECT last FROM ticket_seq WHERE year=?`).get(year);
  return `TKT-${year}-${String(last).padStart(4, '0')}`;
}

// ---------- Audit log ----------
function audit(userId, event, detail = '') {
  db.prepare(`INSERT INTO audit_log (user_id,event,detail) VALUES (?,?,?)`).run(userId || null, event, detail);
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
function fmtDateTime(s) {
  if (!s) return '';
  const d = new Date(String(s).includes('T') ? s : s.replace(' ', 'T') + 'Z');
  if (isNaN(d)) return s;
  return d.toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' });
}
function fmtBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1048576).toFixed(1)} MB`;
}
function daysSince(s) {
  const d = new Date(String(s).includes('T') ? s : s.replace(' ', 'T') + 'Z');
  return Math.max(0, Math.floor((Date.now() - d.getTime()) / 86400000));
}
function isImage(mime) { return /^image\//.test(mime || ''); }

module.exports = {
  hashPassword, verifyPassword, getSetting, setSetting, attachmentsDir,
  nextTicketNo, audit, parseCSV, toCSV, csvCell, fmtDateTime, fmtBytes, daysSince, isImage
};
