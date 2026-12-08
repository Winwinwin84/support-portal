const PDFDocument = require('pdfkit');
const fs = require('fs');
const db = require('../db');
const { getSetting, fmtDateTime, fmtIsoDate, fmtBytes, daysSince } = require('./helpers');
const { getTicket } = require('./tickets');

const INK = '#2d2d2a';
const MUTED = '#8a857c';
const LINE = '#e5e0d8';
const ACCENT = '#c86d51';
const SAGE = '#5f7a61';

function buffer(doc) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    doc.on('data', c => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    doc.end();
  });
}

async function header(doc, subtitle) {
  const company = await getSetting('company_name');
  const logo = await getSetting('logo_path');
  let x = 50;
  if (logo && fs.existsSync(logo)) {
    try { doc.image(logo, 50, 42, { fit: [140, 46] }); x = 205; } catch { /* bad logo, skip */ }
  }
  doc.font('Helvetica-Bold').fontSize(16).fillColor(INK).text(company, x, 46);
  doc.font('Helvetica').fontSize(9).fillColor(MUTED).text(subtitle, x, 66);
  doc.moveTo(50, 88).lineTo(545, 88).lineWidth(1).strokeColor(LINE).stroke();
  doc.y = 100;
  return company;
}

function sectionTitle(doc, text) {
  if (doc.y > 700) doc.addPage();
  doc.moveDown(0.8);
  doc.font('Helvetica-Bold').fontSize(11).fillColor(SAGE).text(text.toUpperCase(), 50, doc.y, { characterSpacing: 1 });
  doc.moveTo(50, doc.y + 2).lineTo(545, doc.y + 2).lineWidth(0.7).strokeColor(LINE).stroke();
  doc.moveDown(0.6);
  doc.font('Helvetica').fontSize(10).fillColor(INK);
  doc.x = 50;
}

function metaRow(doc, label, value, color) {
  doc.font('Helvetica-Bold').fontSize(9).fillColor(MUTED).text(label, 50, doc.y, { width: 150, continued: false });
  const y = doc.y - 11;
  doc.font('Helvetica').fontSize(10).fillColor(color || INK).text(value || '—', 205, y);
  doc.x = 50;
}

async function ticketReportPdf(ticketId, { internal = false } = {}) {
  const t = await getTicket(ticketId);
  if (!t) throw new Error('Ticket not found');
  const doc = new PDFDocument({ size: 'A4', margin: 50, autoFirstPage: true });
  const company = await header(doc, 'ENGINEERING SERVICE REPORT');

  doc.font('Helvetica-Bold').fontSize(15).fillColor(INK).text(`Service Report — ${t.ticket_no}`, 50, doc.y);
  doc.moveDown(0.6);

  sectionTitle(doc, 'Report Metadata');
  metaRow(doc, 'Ticket ID', t.ticket_no);
  metaRow(doc, 'Status', t.status, ACCENT);
  metaRow(doc, 'Customer Company', t.company_name);
  metaRow(doc, 'Project', t.project_name);
  metaRow(doc, 'Raised By', t.creator_name || '—');
  metaRow(doc, 'Assigned Engineer', t.engineer_name || 'Unassigned');
  metaRow(doc, 'Issued', `${fmtDateTime(t.issued_at)}  (${daysSince(t.issued_at)} days open)`);
  metaRow(doc, 'Last Updated', fmtDateTime(t.updated_at));

  sectionTitle(doc, 'Problem Statement');
  doc.fillColor(INK).text(t.description || '—', 50, doc.y, { align: 'left' });

  const fields = await db.all(
    `SELECT f.label, v.value FROM project_fields f
     LEFT JOIN ticket_field_values v ON v.field_id = f.id AND v.ticket_id = $1
     WHERE f.project_id = $2 ORDER BY f.sort_order, f.id`,
    [t.id, t.project_id]
  );
  const withValues = fields.filter(f => f.value);
  if (withValues.length) {
    sectionTitle(doc, 'Project-Specific Information');
    for (const f of withValues) metaRow(doc, f.label, String(f.value));
  }

  sectionTitle(doc, 'Audit Trail / Work Done Log');
  const logs = await db.all(
    `SELECT w.*, u.name AS author FROM work_logs w LEFT JOIN users u ON u.id = w.author_id
     WHERE w.ticket_id = $1 ${internal ? '' : `AND w.visibility = 'customer'`}
     ORDER BY w.created_at, w.id`,
    [t.id]
  );
  if (!logs.length) doc.fillColor(MUTED).text('No work has been logged yet.');
  for (const w of logs) {
    if (doc.y > 720) doc.addPage();
    doc.moveDown(0.3);
    doc.rect(50, doc.y, 3, 14).fill(SAGE);
    doc.font('Helvetica-Bold').fontSize(9.5).fillColor(INK)
      .text(`${w.action}`, 60, doc.y, { continued: true })
      .font('Helvetica').fillColor(MUTED).text(`   ·   ${fmtDateTime(w.created_at)}   ·   ${w.author || 'System'}`);
    if (w.work_done) doc.font('Helvetica').fontSize(9.5).fillColor(INK).text(w.work_done, 60);
    if (internal && w.internal_note) {
      doc.font('Helvetica-Oblique').fontSize(9).fillColor(ACCENT)
        .text(`Internal note: ${w.internal_note}`, 60);
    }
    doc.moveDown(0.4);
  }

  const atts = await db.all(
    `SELECT a.*, u.name AS uploader FROM attachments a LEFT JOIN users u ON u.id = a.uploaded_by
     WHERE a.ticket_id = $1 ORDER BY a.created_at`,
    [t.id]
  );
  if (atts.length) {
    sectionTitle(doc, 'Attachments');
    for (const a of atts)
      doc.fillColor(INK).fontSize(9.5).text(`• ${a.filename}  (${fmtBytes(a.size)}, uploaded ${fmtDateTime(a.created_at)} by ${a.uploader || '—'})`, 55);
  }

  const stamp = () => {
    const r = doc.bufferedPageRange();
    for (let i = 0; i < r.count; i++) {
      doc.switchToPage(i);
      doc.font('Helvetica').fontSize(8).fillColor(MUTED)
        .text(`${company} · ${t.ticket_no} · Generated ${new Date().toISOString().slice(0, 10)} · Page ${i + 1} of ${r.count}`,
          50, 775, { align: 'center', width: 500, lineBreak: false });
    }
  };
  stamp();
  return buffer(doc);
}

async function ticketListPdf(tickets, { title }) {
  const doc = new PDFDocument({ size: 'A4', margin: 50 });
  await header(doc, 'TICKET LIST EXPORT');
  doc.font('Helvetica-Bold').fontSize(14).fillColor(INK).text(title, 50, doc.y);
  doc.font('Helvetica').fontSize(9).fillColor(MUTED).text(`${tickets.length} ticket(s) · Generated ${new Date().toLocaleString('en-GB')}`);
  doc.moveDown(0.8);

  const cols = [
    { label: 'Ticket ID', w: 82 }, { label: 'Project', w: 95 }, { label: 'Title', w: 130 },
    { label: 'Status', w: 78 }, { label: 'Issued', w: 55 }, { label: 'Updated', w: 55 }
  ];
  const drawRow = (vals, bold, bg) => {
    if (doc.y > 760) { doc.addPage(); }
    const y = doc.y;
    let x = 50;
    if (bg) doc.rect(50, y - 2, 500, 16).fill(bg);
    doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(8).fillColor(bold ? '#faf9f6' : INK);
    cols.forEach((c, i) => {
      doc.text(String(vals[i] ?? ''), x + 3, y, { width: c.w - 6, height: 12, ellipsis: true, lineBreak: false });
      x += c.w;
    });
    doc.y = y + 16;
    doc.fillColor(INK);
  };
  drawRow(cols.map(c => c.label), true, SAGE);
  for (const t of tickets) {
    drawRow([t.ticket_no, t.project_name, t.title, t.status, fmtIsoDate(t.issued_at), fmtIsoDate(t.updated_at)], false, LINE);
  }
  return buffer(doc);
}

module.exports = { ticketReportPdf, ticketListPdf };
