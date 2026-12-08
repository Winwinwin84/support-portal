const nodemailer = require('nodemailer');
const { getSetting } = require('./helpers');

async function transporterConfigured() {
  return !!(await getSetting('smtp_host'));
}

async function sendMail({ to, subject, html, text, attachments }) {
  const host = await getSetting('smtp_host');
  if (!host) return { ok: false, error: 'SMTP host is not configured (Admin → System Settings)' };
  try {
    const port = parseInt(await getSetting('smtp_port', '587'), 10);
    const secure = (await getSetting('smtp_secure')) === '1';
    const user = await getSetting('smtp_user');
    const pass = await getSetting('smtp_pass');
    const transporter = nodemailer.createTransport({
      host, port, secure,
      auth: user ? { user, pass } : undefined
    });
    // Proper "Display Name <addr>" From + plain-text alternative: both improve spam scores
    const addr = (await getSetting('smtp_from')) || user || 'support@localhost';
    const fromName = ((await getSetting('company_name')) || 'Support').replace(/"/g, '');
    await transporter.sendMail({
      from: `"${fromName} Support" <${addr}>`,
      to: Array.isArray(to) ? to.join(',') : to,
      subject,
      text: text || undefined,
      html,
      attachments: attachments && attachments.length ? attachments : undefined
    });
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

module.exports = { sendMail, transporterConfigured };
