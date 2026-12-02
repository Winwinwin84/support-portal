const path = require('path');
const express = require('express');
const session = require('express-session');
const config = require('./config');
const db = require('./db');
const SqliteStore = require('./lib/session-store');
const { loadUser, requireLogin } = require('./middleware/auth');
const { fmtDateTime, fmtBytes } = require('./lib/helpers');
const { STATUSES } = require('./lib/tickets');
const { startCron } = require('./cron');

const app = express();
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.disable('x-powered-by');
// Cache-buster for the stylesheet: changes on every server start so browsers never show stale CSS
app.locals.cssVersion = Date.now();

app.use(express.urlencoded({ extended: true, limit: '1mb' }));
app.use('/static', express.static(config.publicDir));

app.use(session({
  store: new SqliteStore(db),
  secret: config.sessionSecret,
  resave: false,
  saveUninitialized: false,
  cookie: { httpOnly: true, sameSite: 'lax', maxAge: 8 * 3600 * 1000 }
}));

app.use((req, res, next) => {
  res.locals.fmtDateTime = fmtDateTime;
  res.locals.fmtBytes = fmtBytes;
  res.locals.STATUSES = STATUSES;
  res.locals.currentPath = req.path;
  res.locals.currentQuery = Object.fromEntries(
    Object.entries(req.query).filter(([, v]) => typeof v === 'string' && v !== ''));
  res.locals.brandName = require('./lib/helpers').getSetting('company_name');
  next();
});
app.use(loadUser);

app.use('/', require('./routes/auth'));
app.use('/portal', require('./routes/portal'));
app.use('/staff', require('./routes/staff'));
app.use('/admin', require('./routes/admin'));
app.use('/tickets', requireLogin, require('./routes/tickets'));

app.use((req, res) => res.status(404).render('error', { message: 'Page not found.' }));
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  if (err && err.code === 'LIMIT_FILE_SIZE')
    return res.status(413).render('error', { message: 'Upload rejected: each file must be 25 MB or smaller.' });
  console.error(err);
  res.status(500).render('error', { message: 'Internal server error: ' + err.message });
});

app.listen(config.port, () => {
  console.log(`Support Portal running on http://localhost:${config.port}`);
  startCron();
});
