const db = require('../db');
const { sendMail } = require('./mailer');
const { audit, fmtDateTime, fmtDate, daysSince, getSetting } = require('./helpers');
const { OPEN_STATUSES } = require('./tickets');
const { ticketListPdf } = require('./pdf');

function esc(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

async function latestWorkSummary(ticketId) {
  const log = await db.get(
    `SELECT work_done FROM work_logs
     WHERE ticket_id = $1 AND visibility = 'customer' AND work_done != ''
     ORDER BY created_at DESC, id DESC LIMIT 1`,
    [ticketId]
  );
  return log ? log.work_done : '—';
}

function buildDigestHtml(company, companyName, projectName, tickets, summaries) {
  const rows = tickets.map((t, i) => `
    <tr>
      <td style="padding:8px;border:1px solid #e5e0d8;font-family:monospace">${esc(t.ticket_no)}</td>
      <td style="padding:8px;border:1px solid #e5e0d8">${esc(t.title)}</td>
      <td style="padding:8px;border:1px solid #e5e0d8">${esc(t.status)}</td>
      <td style="padding:8px;border:1px solid #e5e0d8">${esc(fmtDateTime(t.issued_at))}</td>
      <td style="padding:8px;border:1px solid #e5e0d8;text-align:center">${daysSince(t.issued_at)}</td>
      <td style="padding:8px;border:1px solid #e5e0d8">${esc(summaries[i])}</td>
    </tr>`).join('');
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>Daily Open Ticket Digest — ${esc(projectName)}</title></head>
<body style="margin:0">
  <div style="background:#faf9f6;padding:24px">
    <div style="max-width:860px;margin:0 auto;background:#fff;border:1px solid #e5e0d8;border-radius:10px;overflow:hidden">
      <div style="background:#5f7a61;color:#faf9f6;padding:20px 24px">
        <h2 style="margin:0;font-family:Georgia,serif">${esc(company)} — Daily Open Ticket Digest</h2>
        <p style="margin:6px 0 0;opacity:.85">${esc(companyName)} · Project: ${esc(projectName)} · ${esc(fmtDate(new Date()))}</p>
      </div>
      <div style="padding:20px 24px;color:#2d2d2a;font-family:Arial,sans-serif;font-size:14px">
        <p>The following <strong>${tickets.length}</strong> ticket(s) are currently active
        (Open / In Progress / Pending Customer):</p>
        <table style="border-collapse:collapse;width:100%">
          <tr style="background:#f5f3ef;text-align:left">
            <th style="padding:8px;border:1px solid #e5e0d8">Ticket ID</th>
            <th style="padding:8px;border:1px solid #e5e0d8">Title</th>
            <th style="padding:8px;border:1px solid #e5e0d8">Status</th>
            <th style="padding:8px;border:1px solid #e5e0d8">Issued</th>
            <th style="padding:8px;border:1px solid #e5e0d8">Days Open</th>
            <th style="padding:8px;border:1px solid #e5e0d8">Latest Update</th>
          </tr>
          ${rows}
        </table>
        <p style="margin-top:18px;color:#8a857c">A PDF copy of this digest is attached. This is an automated report from the ${esc(company)} Support Portal.</p>
      </div>
    </div>
  </div>
</body></html>`;
}

// Plain-text alternative part: HTML-only mail is a common spam trigger.
function buildDigestText(company, companyName, projectName, tickets, summaries) {
  const lines = tickets.map((t, i) =>
    `  ${t.ticket_no} | ${t.status} | ${daysSince(t.issued_at)}d open | ${t.title}\n` +
    `    Latest: ${summaries[i].replace(/\s+/g, ' ').slice(0, 160)}`);
  return `${company} — Daily Open Ticket Digest\n` +
    `${companyName} · Project: ${projectName} · ${fmtDate(new Date())}\n\n` +
    `${tickets.length} ticket(s) currently active:\n\n${lines.join('\n')}\n\n` +
    `A PDF copy of this digest is attached.\n` +
    `Automated report from the ${company} Support Portal.`;
}

async function runDigest({ manual = false } = {}) {
  const results = [];
  const company = await getSetting('company_name');
  const statusPlaceholders = OPEN_STATUSES.map((_, i) => `$${i + 1}`).join(',');
  const projects = await db.all(
    `SELECT p.id, p.name AS project_name, c.name AS company_name,
            (SELECT STRING_AGG(email, ',') FROM project_digest_emails e WHERE e.project_id = p.id) AS emails
     FROM projects p JOIN companies c ON c.id = p.company_id
     WHERE EXISTS (SELECT 1 FROM project_digest_emails e WHERE e.project_id = p.id)
       AND EXISTS (SELECT 1 FROM tickets t WHERE t.project_id = p.id AND t.status IN (${statusPlaceholders}))
     ORDER BY c.name, p.name`,
    OPEN_STATUSES
  );

  const ticketPlaceholders = OPEN_STATUSES.map((_, i) => `$${i + 2}`).join(',');
  for (const p of projects) {
    const tickets = await db.all(
      `SELECT * FROM tickets WHERE project_id = $1 AND status IN (${ticketPlaceholders}) ORDER BY issued_at`,
      [p.id, ...OPEN_STATUSES]
    );
    const recipients = (p.emails || '').split(',').filter(Boolean);
    if (!tickets.length || !recipients.length) continue;

    const summaries = await Promise.all(tickets.map(t => latestWorkSummary(t.id)));

    // PDF copy of the open-ticket list, attached to the digest email
    let attachments;
    try {
      const pdf = await ticketListPdf(
        tickets.map(t => ({ ...t, project_name: p.project_name })),
        { title: `Daily Open Ticket Digest — ${p.company_name} / ${p.project_name}` }
      );
      const stamp = new Intl.DateTimeFormat('en-CA', { timeZone: require('../config').timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
      const slug = p.project_name.replace(/[^a-z0-9]+/gi, '-').toLowerCase();
      attachments = [{ filename: `digest-${slug}-${stamp}.pdf`, content: pdf, contentType: 'application/pdf' }];
    } catch (e) {
      console.error(`Digest PDF generation failed for project ${p.project_name}:`, e);
    }
    const res = await sendMail({
      to: recipients,
      subject: `Open tickets summary — ${p.project_name} (${tickets.length} active)`,
      html: buildDigestHtml(company, p.company_name, p.project_name, tickets, summaries),
      text: buildDigestText(company, p.company_name, p.project_name, tickets, summaries),
      attachments
    });
    results.push({ project: p.project_name, recipients: recipients.length, tickets: tickets.length, ...res });
    await audit(null, manual ? 'digest.manual' : 'digest.daily',
      `project=${p.project_name} tickets=${tickets.length} to=${recipients.join(';')} ${res.ok ? 'OK' : 'FAILED: ' + res.error}`);
  }
  if (!results.length) await audit(null, manual ? 'digest.manual' : 'digest.daily', 'No projects with open tickets and digest recipients');
  return results;
}

module.exports = { runDigest };
