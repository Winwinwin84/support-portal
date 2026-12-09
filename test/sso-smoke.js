// Standalone smoke test for the launch-SSO token library (no database needed).
// Run: node test/sso-smoke.js

const assert = require('assert');
const crypto = require('crypto');
const { verifyLaunchToken, consumeJti, verifyAgainstHub } = require('../src/lib/sso');

const SECRET = 'smoke-test-secret-0123456789abcdef';

function b64url(buf) {
  return Buffer.from(buf).toString('base64url');
}

function mintToken(payload, secret = SECRET) {
  const encoded = b64url(JSON.stringify(payload));
  const sig = b64url(crypto.createHmac('sha256', secret).update(encoded).digest());
  return `${encoded}.${sig}`;
}

function basePayload(overrides = {}) {
  return {
    sub: 'STAFF-042',
    name: 'Test Staff',
    email: 'staff@bitmap.local',
    role: 'staff',
    exp: Math.floor(Date.now() / 1000) + 30,
    jti: crypto.randomBytes(12).toString('hex'),
    ...overrides,
  };
}

// 1. Valid token verifies and returns the payload.
{
  const payload = basePayload();
  const verified = verifyLaunchToken(mintToken(payload), SECRET);
  assert.strictEqual(verified.sub, 'STAFF-042');
  assert.strictEqual(verified.email, 'staff@bitmap.local');
  console.log('ok  valid token accepted');
}

// 2. Tampered signature rejected.
{
  const token = mintToken(basePayload());
  const [body] = token.split('.');
  assert.throws(() => verifyLaunchToken(`${body}.AAAA`, SECRET), /signature/);
  console.log('ok  tampered signature rejected');
}

// 3. Token signed with a different secret rejected.
{
  assert.throws(() => verifyLaunchToken(mintToken(basePayload(), 'other-secret'), SECRET), /signature/);
  console.log('ok  foreign secret rejected');
}

// 4. Expired token rejected.
{
  const token = mintToken(basePayload({ exp: Math.floor(Date.now() / 1000) - 60 }));
  assert.throws(() => verifyLaunchToken(token, SECRET), /expired/);
  console.log('ok  expired token rejected');
}

// 5. Malformed tokens rejected.
{
  for (const junk of ['', 'garbage', 'a.b', `${b64url('{"no":"fields"}')}.x`]) {
    assert.throws(() => verifyLaunchToken(junk, SECRET));
  }
  console.log('ok  malformed tokens rejected');
}

// 6. Replay of the same jti blocked; distinct jtis pass.
{
  const token = mintToken(basePayload({ jti: 'fixed-jti' }));
  const payload = verifyLaunchToken(token, SECRET);
  assert.strictEqual(consumeJti(payload.jti), true);
  assert.strictEqual(consumeJti(payload.jti), false);
  assert.strictEqual(consumeJti('another-jti'), true);
  console.log('ok  replay blocked, fresh jti accepted');
}

// 7. Hub credential fallback: valid response returned, refusals and errors become null.
(async () => {
  const okFetch = async (url, opts) => {
    assert.ok(url.endsWith('/api/auth/verify'));
    assert.strictEqual(opts.headers['X-SSO-Secret'], 'svc-secret');
    const body = JSON.parse(opts.body);
    assert.strictEqual(body.identifier, 'jsmith');
    return { ok: true, json: async () => ({ valid: true, staff_id: 'STF-1', username: 'jsmith' }) };
  };
  const hubUser = await verifyAgainstHub('jsmith', 'pw', { hubUrl: 'http://hub.test/', secret: 'svc-secret', fetchFn: okFetch });
  assert.strictEqual(hubUser.staff_id, 'STF-1');

  const refuseFetch = async () => ({ ok: false, json: async () => ({}) });
  assert.strictEqual(await verifyAgainstHub('x', 'y', { hubUrl: 'http://hub.test', secret: 's', fetchFn: refuseFetch }), null);
  assert.strictEqual(await verifyAgainstHub('x', 'y', { hubUrl: '', secret: 's' }), null);
  assert.strictEqual(await verifyAgainstHub('x', 'y', { hubUrl: 'http://hub.test', secret: 's', fetchFn: async () => { throw new Error('down'); } }), null);
  console.log('ok  hub fallback accepts valid, nulls on refusal/error/unconfigured');

  console.log('\nAll SSO token smoke tests passed.');
})();
