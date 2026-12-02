const nodemailer = require('nodemailer');
const { getSetting } = require('./helpers');

function transporterConfigured() {
  return !!getSetting('smtp_host');
}

function sendMail({ to, subject, html, attachments }) {
  return new Promise((resolve) => {
    const host = getSetting('smtp_host');
    if (!host) return resolve({ ok: false, error: 'SMTP host is not configured (Admin → System Settings)' });
    try {
      const port = parseInt(getSetting('smtp_port', '587'), 10);
      const secure = getSetting('smtp_secure') === '1';
      const user = getSetting('smtp_user');
      const pass = getSetting('smtp_pass');
      const transporter = nodemailer.createTransport({
        host, port, secure,
        auth: user ? { user, pass } : undefined
      });
      transporter.sendMail({
        from: getSetting('smtp_from') || user || 'support@localhost',
        to: Array.isArray(to) ? to.join(',') : to,
        subject, html,
        attachments: attachments && attachments.length ? attachments : undefined
      }, (err) => {
        if (err) resolve({ ok: false, error: err.message });
        else resolve({ ok: true });
      });
    } catch (e) { resolve({ ok: false, error: e.message }); }
  });
}

module.exports = { sendMail, transporterConfigured };
