const config = require('../config');

/**
 * Ask the project tracker to raise a delivery task for this ticket.
 * The tracker matches its plan via the shared registry project id and
 * keeps one task per ticket (idempotent). The ticket reference is stored
 * on the task; no ticket data is copied beyond title/description.
 */
async function createTrackerTask({ ticket, user }) {
  if (!config.ssoSecret) {
    const err = new Error('SSO_SHARED_SECRET is not configured on this server.');
    err.code = 'NO_SECRET';
    throw err;
  }

  const res = await fetch(`${config.trackerUrl}/api/tickets/create-task`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Internal-Token': config.ssoSecret
    },
    body: JSON.stringify({
      ticketing_project_id: ticket.project_id,
      ticket_id: ticket.id,
      ticket_no: ticket.ticket_no,
      title: ticket.title,
      description: ticket.description,
      created_by: user.user_id || user.name || ''
    }),
    signal: AbortSignal.timeout(15000)
  });

  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(body.error || `Tracker responded with HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return body;
}

async function getTrackerTaskStatus({ ticket }) {
  if (!config.ssoSecret) return { exists: false };

  const res = await fetch(
    `${config.trackerUrl}/api/tickets/task-status?ticketing_project_id=${encodeURIComponent(ticket.project_id)}&ticket_id=${encodeURIComponent(ticket.id)}`,
    {
      headers: { 'X-Internal-Token': config.ssoSecret },
      signal: AbortSignal.timeout(8000)
    }
  );
  if (!res.ok) {
    const err = new Error(`Tracker responded with HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

module.exports = { createTrackerTask, getTrackerTaskStatus };
