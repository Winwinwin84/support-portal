const { Store } = require('express-session');

// Minimal SQLite-backed session store (survives restarts, zero extra deps).
class SqliteStore extends Store {
  constructor(db) {
    super();
    this._get = db.prepare(`SELECT sess FROM sessions WHERE sid = ? AND (expire IS NULL OR expire > ?)`);
    this._set = db.prepare(`INSERT OR REPLACE INTO sessions (sid,sess,expire) VALUES (?,?,?)`);
    this._del = db.prepare(`DELETE FROM sessions WHERE sid = ?`);
    setInterval(() => {
      try { db.prepare(`DELETE FROM sessions WHERE expire IS NOT NULL AND expire <= ?`).run(Date.now()); } catch { /* shutdown */ }
    }, 15 * 60 * 1000).unref();
  }
  get(sid, cb) {
    try {
      const r = this._get.get(sid, Date.now());
      cb(null, r ? JSON.parse(r.sess) : null);
    } catch (e) { cb(e); }
  }
  set(sid, sess, cb) {
    try {
      const exp = sess.cookie && sess.cookie.maxAge ? Date.now() + sess.cookie.maxAge : null;
      this._set.run(sid, JSON.stringify(sess), exp);
      if (cb) cb();
    } catch (e) { if (cb) cb(e); }
  }
  destroy(sid, cb) {
    try { this._del.run(sid); if (cb) cb(); } catch (e) { if (cb) cb(e); }
  }
}

module.exports = SqliteStore;
