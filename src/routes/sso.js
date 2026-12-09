const express = require('express');
const crypto = require('crypto');
const config = require('../config');
const db = require('../db');
const { hashPassword, audit } = require('../lib/helpers');
const { verifyLaunchToken, consumeJti } = require('../lib/sso');
const { asyncHandler } = require('../middleware/auth');

const router = express.Router();

// GET /sso/consume?token=... — Staff Hub launch hand-off (staff accounts only).
router.get('/consume', asyncHandler(async (req, res) => {
  if (!config.ssoSecret) {
    return res.status(503).render('error', { message: 'SSO launch is not configured on this server.' });
  }

  let payload;
  try {
    payload = verifyLaunchToken(String(req.query.token || ''), config.ssoSecret);
  } catch (err) {
    return res.status(403).render('error', { message: 'Launch failed: ' + err.message });
  }

  if (!consumeJti(payload.jti)) {
    return res.status(403).render('error', { message: 'Launch token was already used.' });
  }

  const sub = String(payload.sub).trim();
  const email = payload.email ? String(payload.email).trim().toLowerCase() : null;

  let u = await db.get(
    `SELECT * FROM users WHERE lower(user_id) = $1 OR ($2::text IS NOT NULL AND lower(email) = $2)`,
    [sub.toLowerCase(), email]
  );

  if (!u) {
    // First launch for this staff member: provision a staff account with an
    // unusable password (SSO is the entry path; admins can set a password later).
    const hash = hashPassword(crypto.randomBytes(32).toString('hex'));
    await db.run(
      `INSERT INTO users (user_id, email, password_hash, name, role, is_admin, active)
       VALUES ($1, $2, $3, $4, 'staff', $5, 1)`,
      [sub, email, hash, String(payload.name || sub), payload.role === 'admin' ? 1 : 0]
    );
    u = await db.get(`SELECT * FROM users WHERE lower(user_id) = $1`, [sub.toLowerCase()]);
  }

  // Hard boundary: customer accounts can never be entered via SSO launch.
  if (u.role !== 'staff') {
    return res.status(403).render('error', { message: 'Only engineering team accounts can be launched this way.' });
  }
  if (!u.active) {
    return res.status(403).render('error', { message: 'This account has been deactivated. Contact your administrator.' });
  }

  req.session.regenerate(async (err) => {
    if (err) {
      console.error('Session regenerate error:', err);
      return res.status(500).render('error', { message: 'Could not create session.' });
    }
    req.session.uid = u.id;
    await audit(u.id, 'login', 'entry=sso');
    res.redirect(u.is_admin ? '/admin' : '/staff');
  });
}));

module.exports = router;
