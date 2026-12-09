const express = require('express');
const crypto = require('crypto');
const config = require('../config');
const db = require('../db');
const { hashPassword, verifyPassword, audit } = require('../lib/helpers');
const { verifyAgainstHub } = require('../lib/sso');
const { asyncHandler } = require('../middleware/auth');

const router = express.Router();

const HOME = { customer: '/portal/overview', staff: '/staff' };

router.get('/', (req, res) => {
  const u = res.locals.user;
  if (u) return res.redirect(HOME[u.role] || '/');
  res.render('login', { tab: req.query.tab || 'customer', error: null });
});

// Single POST endpoint; `entry` = customer | staff | admin
router.post('/login', asyncHandler(async (req, res) => {
  const { entry = 'customer', identifier = '', password = '' } = req.body;
  const fail = (msg) => {
    req.session.destroy(() => {});
    return res.status(401).render('login', { tab: entry, error: msg });
  };
  const id = identifier.trim().toLowerCase();
  let u = await db.get(
    `SELECT u.*, c.name AS company_name FROM users u
     LEFT JOIN companies c ON c.id = u.company_id
     WHERE lower(u.email) = $1 OR lower(u.user_id) = $2`,
    [id, id]
  );
  const localOk = u && verifyPassword(password, u.password_hash);

  // Staff/admin entries fall back to Staff Hub (source of truth for staff
  // credentials) when there is no local match. Customers never touch the hub.
  if (!localOk && entry !== 'customer') {
    const hub = await verifyAgainstHub(identifier.trim(), password, {
      hubUrl: config.hubUrl, secret: config.ssoSecret
    });
    if (hub) {
      u = await provisionFromHub(hub);
    }
  }

  if (!u || !(localOk || u._hubVerified)) return fail('Invalid credentials.');
  if (!u.active) return fail('This account has been deactivated. Contact your administrator.');

  // Entry-point role enforcement (tenant isolation is data-level, this is UX-level routing)
  if (entry === 'customer' && u.role !== 'customer') return fail('Please use the Engineering Team or Admin login.');
  if (entry === 'staff' && u.role !== 'staff') return fail('Please use the Customer Portal login.');
  if (entry === 'admin' && (u.role !== 'staff' || !u.is_admin)) return fail('Administrator credentials required.');

  req.session.regenerate(async (err) => {
    if (err) {
      console.error('Session regenerate error:', err);
      return fail('Could not create session.');
    }
    req.session.uid = u.id;
    await audit(u.id, 'login', `entry=${entry}`);
    res.redirect(entry === 'admin' ? '/admin' : HOME[u.role]);
  });
}));

/**
 * Find or create the local staff account matching a Staff Hub verification.
 * Passwords are random and unusable here: Staff Hub verifies every login.
 */
async function provisionFromHub(hub) {
  const userId = String(hub.staff_id || hub.username).trim();
  const email = hub.email ? String(hub.email).trim().toLowerCase() : null;

  let u = await db.get(
    `SELECT * FROM users WHERE lower(user_id) = $1 OR ($2::text IS NOT NULL AND lower(email) = $2)`,
    [userId.toLowerCase(), email]
  );

  if (!u) {
    await db.run(
      `INSERT INTO users (user_id, email, password_hash, name, role, is_admin, active)
       VALUES ($1, $2, $3, $4, 'staff', $5, 1)`,
      [userId, email, hashPassword(crypto.randomBytes(32).toString('hex')), hub.name || userId, hub.role === 'admin' ? 1 : 0]
    );
    u = await db.get(`SELECT * FROM users WHERE lower(user_id) = $1`, [userId.toLowerCase()]);
  }

  if (!u) return null;

  // Customer accounts can never be entered via Staff Hub verification.
  if (u.role !== 'staff') return null;

  u._hubVerified = true;
  return u;
}

router.get('/logout', asyncHandler(async (req, res) => {
  if (req.session && req.session.uid) await audit(req.session.uid, 'logout', '');
  req.session.destroy(() => res.redirect('/'));
}));

module.exports = router;
