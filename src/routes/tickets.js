const express = require('express');
const fs = require('fs');
const db = require('../db');
const { flash } = require('../middleware/auth');
const { getTicket, setStatus, setAssignee, logWork, STATUSES, visibleProjectIds } = require('../lib/tickets');
const { upload, cleanupFiles, attachmentPath, persistAttachments } = require('../lib/upload');
const { audit, isImage } = require('../lib/helpers');
const { ticketReportPdf } = require('../lib/pdf');

const router = express.Router();

function loadAndAuthorize(req, res, next) {
  const t = getTicket(+req.params.id);
  if (!t) return res.status(404).render('error', { message: 'Ticket not found.' });
  const u = res.locals.user;
  const isStaff = u.role === 'staff';
  if (!isStaff && t.company_id !== u.company_id)
    return res.status(403).render('error', { message: 'You do not have access to this ticket.' });
  // customer users only see tickets in projects allocated to them
  if (!isStaff && !visibleProjectIds(u).includes(t.project_id))
    return res.status(403).render('error', { message: 'You are not allocated to this project.' });
  res.locals.ticket = t;
  res.locals.isStaff = isStaff;
  next();
}

router.get('/:id', loadAndAuthorize, (req, res) => {
  const t = res.locals.ticket;
  const internal = res.locals.isStaff;
  const fields = db.prepare(`
    SELECT f.label, f.type, v.value FROM project_fields f
    LEFT JOIN ticket_field_values v ON v.field_id = f.id AND v.ticket_id = ?
    WHERE f.project_id = ? ORDER BY f.sort_order, f.id`).all(t.id, t.project_id)
    .filter(f => f.value != null && f.value !== '');
  const logs = db.prepare(`
    SELECT w.*, u.name AS author FROM work_logs w LEFT JOIN users u ON u.id = w.author_id
    WHERE w.ticket_id = ? ${internal ? '' : `AND w.visibility = 'customer'`}
    ORDER BY w.created_at, w.id`).all(t.id);
  const attachments = db.prepare(`
    SELECT a.*, u.name AS uploader FROM attachments a LEFT JOIN users u ON u.id = a.uploaded_by
    WHERE a.ticket_id = ? ORDER BY a.created_at`).all(t.id);
  const engineers = internal ? db.prepare(`SELECT id,name FROM users WHERE role='staff' AND active=1 ORDER BY name`).all() : [];
  res.render('tickets/detail', { fields, logs, attachments, engineers, STATUSES, isImage });
});

// ---- Staff actions ----
router.post('/:id/status', loadAndAuthorize, (req, res) => {
  if (!res.locals.isStaff) return res.status(403).send('Forbidden');
  const { status } = req.body;
  if (!STATUSES.includes(status)) return res.status(400).send('Invalid status');
  setStatus(res.locals.ticket.id, status, res.locals.user.id);
  audit(res.locals.user.id, 'ticket.status', `${res.locals.ticket.ticket_no} -> ${status}`);
  flash(req, 'success', `Status updated to "${status}".`);
  res.redirect('/tickets/' + res.locals.ticket.id);
});

router.post('/:id/assign', loadAndAuthorize, (req, res) => {
  if (!res.locals.isStaff) return res.status(403).send('Forbidden');
  setAssignee(res.locals.ticket.id, +req.body.assignee_id || null, res.locals.user.id);
  flash(req, 'success', 'Assignment updated.');
  res.redirect('/tickets/' + res.locals.ticket.id);
});

router.post('/:id/worklog', loadAndAuthorize, upload.array('attachments'), (req, res) => {
  if (!res.locals.isStaff) { cleanupFiles(req.files); return res.status(403).send('Forbidden'); }
  try {
    const { work_done = '', internal_note = '', visibility = 'customer', status } = req.body;
    if (!work_done.trim() && !internal_note.trim()) throw new Error('Enter a work-done summary or internal note.');
    logWork({
      ticketId: res.locals.ticket.id, authorId: res.locals.user.id, action: 'Work Done',
      workDone: work_done.trim(), internalNote: internal_note.trim(),
      visibility: visibility === 'internal' ? 'internal' : 'customer'
    });
    if (status && STATUSES.includes(status) && status !== res.locals.ticket.status)
      setStatus(res.locals.ticket.id, status, res.locals.user.id);
    if (req.files && req.files.length) {
      const saved = persistAttachments(req.files, res.locals.ticket.id, res.locals.user.id);
      const names = saved.map(f => f.filename).join(', ');
      logWork({ ticketId: res.locals.ticket.id, authorId: res.locals.user.id, action: 'Attachment',
        workDone: `Uploaded: ${names}`, visibility: 'customer' });
    }
    audit(res.locals.user.id, 'worklog.add', res.locals.ticket.ticket_no);
    flash(req, 'success', 'Work log entry added.');
  } catch (e) {
    cleanupFiles(req.files);
    flash(req, 'error', e.message);
  }
  res.redirect('/tickets/' + res.locals.ticket.id);
});

// ---- Attachment download (tenant-checked) ----
router.get('/:id/attachments/:attId', loadAndAuthorize, (req, res) => {
  const a = db.prepare(`SELECT * FROM attachments WHERE id=? AND ticket_id=?`).get(+req.params.attId, res.locals.ticket.id);
  if (!a) return res.status(404).send('Attachment not found');
  const full = attachmentPath(a.stored_name);
  if (!full || !fs.existsSync(full)) return res.status(404).send('File missing on disk');
  res.download(full, a.filename);
});

// Inline preview for images
router.get('/:id/attachments/:attId/preview', loadAndAuthorize, (req, res) => {
  const a = db.prepare(`SELECT * FROM attachments WHERE id=? AND ticket_id=?`).get(+req.params.attId, res.locals.ticket.id);
  if (!a || !isImage(a.mime)) return res.status(404).send('Not previewable');
  const full = attachmentPath(a.stored_name);
  if (!full || !fs.existsSync(full)) return res.status(404).send('File missing on disk');
  res.setHeader('Content-Type', a.mime);
  fs.createReadStream(full).pipe(res);
});

// ---- Single-ticket PDF service report ----
router.get('/:id/report.pdf', loadAndAuthorize, async (req, res) => {
  const buf = await ticketReportPdf(res.locals.ticket.id, { internal: res.locals.isStaff });
  const name = `Service-Report-${res.locals.ticket.ticket_no}.pdf`;
  if (req.query.inline === '1') res.setHeader('Content-Disposition', `inline; filename="${name}"`);
  else res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
  res.setHeader('Content-Type', 'application/pdf');
  res.send(buf);
});

module.exports = router;
