// Launch SSO (consumer side): verifies short-lived HMAC tokens minted by Staff Hub.
// Token format matches Staff Hub: base64url(JSON payload) + '.' + base64url(HMAC-SHA256).

const crypto = require('crypto');

/** jti -> expiry timestamp (ms). Single-process app, so an in-memory set is enough. */
const usedJtis = new Map();

function b64url(input) {
  return Buffer.from(input).toString('base64url');
}

function verifyLaunchToken(token, secret, { leewaySec = 5 } = {}) {
  const parts = String(token || '').split('.');
  if (parts.length !== 2) throw new Error('malformed token.');

  const [encoded, signature] = parts;
  const expected = b64url(crypto.createHmac('sha256', secret).update(encoded).digest());

  const a = Buffer.from(signature);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    throw new Error('invalid token signature.');
  }

  let payload;
  try {
    payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
  } catch {
    throw new Error('malformed token.');
  }

  if (!payload || typeof payload.sub !== 'string' || typeof payload.exp !== 'number' || typeof payload.jti !== 'string') {
    throw new Error('malformed token.');
  }

  if (payload.exp + leewaySec < Math.floor(Date.now() / 1000)) {
    throw new Error('token expired.');
  }

  return payload;
}

/** Returns false if this jti was already consumed (replay). */
function consumeJti(jti, ttlMs = 120000) {
  const now = Date.now();
  for (const [id, expiry] of usedJtis) {
    if (expiry <= now) usedJtis.delete(id);
  }
  if (usedJtis.has(jti)) return false;
  usedJtis.set(jti, now + ttlMs);
  return true;
}

module.exports = { verifyLaunchToken, consumeJti };
