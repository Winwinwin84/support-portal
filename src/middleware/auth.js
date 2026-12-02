const db = require('../db');

function loadUser(req, res, next) {
  res.locals.user = null;
  res.locals.flash = null;
  if (req.session && req.session.uid) {
    const u = db.prepare(`
      SELECT u.*, c.name AS company_name FROM users u
      LEFT JOIN companies c ON c.id = u.company_id WHERE u.id = ? AND u.active = 1`).get(req.session.uid);
    if (u) {
      res.locals.user = u;
      res.locals.companyName = u.company_name || '';
    } else {
      req.session.destroy(() => {});
    }
  }
  if (req.session && req.session.flash) {
    res.locals.flash = req.session.flash;
    delete req.session.flash;
  }
  next();
}

function flash(req, type, msg) {
  if (req.session) req.session.flash = { type, msg };
}

function requireLogin(req, res, next) {
  if (!res.locals.user) return res.redirect('/');
  next();
}
function requireCustomer(req, res, next) {
  if (!res.locals.user) return res.redirect('/');
  if (res.locals.user.role !== 'customer') return res.status(403).render('error', { message: 'Customer access only.' });
  next();
}
function requireStaff(req, res, next) {
  if (!res.locals.user) return res.redirect('/');
  if (res.locals.user.role !== 'staff') return res.status(403).render('error', { message: 'Engineering team access only.' });
  next();
}
function requireAdmin(req, res, next) {
  if (!res.locals.user) return res.redirect('/');
  if (res.locals.user.role !== 'staff' || !res.locals.user.is_admin)
    return res.status(403).render('error', { message: 'Administrator access only.' });
  next();
}

module.exports = { loadUser, requireLogin, requireCustomer, requireStaff, requireAdmin, flash };
