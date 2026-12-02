const express = require('express');
const db = require('../db');
const { verifyPassword, audit } = require('../lib/helpers');
const { flash } = require('../middleware/auth');

const router = express.Router();

const HOME = { customer: '/portal', staff: '/staff' };

router.get('/', (req, res) => {
  const u = res.locals.user;
  if (u) return res.redirect(HOME[u.role] || '/');
  res.render('login', { tab: req.query.tab || 'customer', error: null });
});

// Single POST endpoint; `entry` = customer | staff | admin
router.post('/login', (req, res) => {
  const { entry = 'customer', identifier = '', password = '' } = req.body;
  const fail = (msg) => {
    req.session.destroy(() => {});
    return res.status(401).render('login', { tab: entry, error: msg });
  };
  const id = identifier.trim().toLowerCase();
  const u = db.prepare(`
    SELECT u.*, c.name AS company_name FROM users u
    LEFT JOIN companies c ON c.id = u.company_id
    WHERE lower(u.email) = ? OR lower(u.user_id) = ?`).get(id, id);
  if (!u || !verifyPassword(password, u.password_hash)) return fail('Invalid credentials.');
  if (!u.active) return fail('This account has been deactivated. Contact your administrator.');

  // Entry-point role enforcement (tenant isolation is data-level, this is UX-level routing)
  if (entry === 'customer' && u.role !== 'customer') return fail('Please use the Engineering Team or Admin login.');
  if (entry === 'staff' && u.role !== 'staff') return fail('Please use the Customer Portal login.');
  if (entry === 'admin' && (u.role !== 'staff' || !u.is_admin)) return fail('Administrator credentials required.');

  req.session.regenerate(() => {
    req.session.uid = u.id;
    audit(u.id, 'login', `entry=${entry}`);
    res.redirect(entry === 'admin' ? '/admin' : HOME[u.role]);
  });
});

router.get('/logout', (req, res) => {
  if (req.session && req.session.uid) audit(req.session.uid, 'logout', '');
  req.session.destroy(() => res.redirect('/'));
});

module.exports = router;
