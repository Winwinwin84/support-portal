const { Store } = require('express-session');

// Minimal PostgreSQL-backed session store.
class PgStore extends Store {
  constructor(db) {
    super();
    this.db = db;
    setInterval(() => {
      this.db.run(`DELETE FROM sessions WHERE expire IS NOT NULL AND expire <= $1`, [Date.now()])
        .catch(() => { /* shutdown */ });
    }, 15 * 60 * 1000).unref();
  }

  async get(sid, cb) {
    try {
      const r = await this.db.get(
        `SELECT sess FROM sessions WHERE sid = $1 AND (expire IS NULL OR expire > $2)`,
        [sid, Date.now()]
      );
      cb(null, r ? JSON.parse(r.sess) : null);
    } catch (e) {
      cb(e);
    }
  }

  async set(sid, sess, cb) {
    try {
      const exp = sess.cookie && sess.cookie.maxAge ? Date.now() + sess.cookie.maxAge : null;
      await this.db.run(
        `INSERT INTO sessions (sid, sess, expire) VALUES ($1, $2, $3)
         ON CONFLICT (sid) DO UPDATE SET sess = EXCLUDED.sess, expire = EXCLUDED.expire`,
        [sid, JSON.stringify(sess), exp]
      );
      if (cb) cb();
    } catch (e) {
      if (cb) cb(e);
    }
  }

  async destroy(sid, cb) {
    try {
      await this.db.run(`DELETE FROM sessions WHERE sid = $1`, [sid]);
      if (cb) cb();
    } catch (e) {
      if (cb) cb(e);
    }
  }
}

module.exports = PgStore;
