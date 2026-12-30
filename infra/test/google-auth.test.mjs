import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { AuthError, createVerifier, googleJwks } from '../src/google-auth.mjs';

const CLIENT = '123456789-abc.apps.googleusercontent.com';
const NOW = 1_800_000_000_000;
const mkKey = kid => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  return { kid, privateKey, jwk: { ...publicKey.export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' } };
};
const K1 = mkKey('k1'), K2 = mkKey('k2'), ROGUE = mkKey('k1'); // ROGUE reuses k1's id

const b64 = o => Buffer.from(JSON.stringify(o)).toString('base64url');
const token = (claims = {}, { key = K1, header = {} } = {}) => {
  const h = b64({ alg: 'RS256', kid: key.kid, typ: 'JWT', ...header });
  const t = Math.floor(NOW / 1000);
  const p = b64({ iss: 'https://accounts.google.com', aud: CLIENT, sub: '1', email: 'Me@Example.com',
                  email_verified: true, iat: t - 10, exp: t + 3600, ...claims });
  return `Bearer ${h}.${p}.${sign('RSA-SHA256', Buffer.from(`${h}.${p}`), key.privateKey).toString('base64url')}`;
};

const verifier = (jwks = [K1.jwk], { onRefresh } = {}) => createVerifier({
  clientId: CLIENT,
  getAllowedEmails: async () => ['me@example.com'],
  getJwks: async force => { if (force && onRefresh) return onRefresh(); return jwks; },
  now: () => NOW,
});
const rejects = (p, status, re) => assert.rejects(p, e => e instanceof AuthError && e.status === status && re.test(e.message));

test('accepts a valid token for an allowed email (case-insensitive)', async () => {
  assert.deepEqual(await verifier()(token()), { email: 'me@example.com' });
  assert.deepEqual(await verifier()(token({ iss: 'accounts.google.com' })), { email: 'me@example.com' });
});

test('rejects missing and malformed tokens', async () => {
  const v = verifier();
  for (const a of [undefined, '', 'Bearer', 'Bearer a.b', 'Basic abc', 'Bearer !!.!!.!!']) await rejects(v(a), 401, /malformed/);
  await rejects(v('Bearer e30.e30.e30'), 401, /algorithm/);
});

test('rejects a token signed by someone else, even with a matching key id', async () => {
  await rejects(verifier()(token({}, { key: ROGUE })), 401, /bad signature/);
});

test('rejects a tampered payload', async () => {
  const [h, , s] = token().slice(7).split('.');
  const p = b64({ iss: 'https://accounts.google.com', aud: CLIENT, email: 'me@example.com', email_verified: true, exp: 9e9 });
  await rejects(verifier()(`Bearer ${h}.${p}.${s}`), 401, /bad signature/);
});

test('rejects alg=none and HS256 downgrade attempts', async () => {
  await rejects(verifier()(token({}, { header: { alg: 'none' } })), 401, /algorithm/);
  await rejects(verifier()(token({}, { header: { alg: 'HS256' } })), 401, /algorithm/);
});

test('rejects wrong issuer, wrong audience, expired and future tokens', async () => {
  const v = verifier(), t = Math.floor(NOW / 1000);
  await rejects(v(token({ iss: 'https://evil.example' })), 401, /issuer/);
  await rejects(v(token({ aud: 'other-app.apps.googleusercontent.com' })), 401, /audience/);
  await rejects(v(token({ exp: t - 61 })), 401, /expired/);
  await v(token({ exp: t - 30 })); // within clock skew
  await rejects(v(token({ iat: t + 120 })), 401, /not yet valid/);
});

test('403 for unverified or non-allowlisted emails', async () => {
  await rejects(verifier()(token({ email_verified: false })), 403, /not verified/);
  await rejects(verifier()(token({ email_verified: 'true' })), 403, /not verified/);
  await rejects(verifier()(token({ email: 'someone@else.com' })), 403, /not allowed/);
  await rejects(verifier()(token({ email: undefined })), 403, /not allowed/);
});

test('refreshes keys once when Google has rotated them', async () => {
  let refreshed = 0;
  const v = verifier([K1.jwk], { onRefresh: () => (refreshed++, [K1.jwk, K2.jwk]) });
  assert.deepEqual(await v(token({}, { key: K2 })), { email: 'me@example.com' });
  assert.equal(refreshed, 1);
  await rejects(verifier([K1.jwk], { onRefresh: () => [K1.jwk] })(token({}, { key: K2 })), 401, /unknown signing key/);
});

test('googleJwks caches by Cache-Control max-age', async () => {
  let t = NOW, calls = 0;
  const fetchFn = async url => {
    calls++;
    assert.equal(url, 'https://www.googleapis.com/oauth2/v3/certs');
    return { ok: true, headers: new Map([['cache-control', 'public, max-age=100']]), json: async () => ({ keys: [K1.jwk] }) };
  };
  const get = googleJwks({ fetchFn, now: () => t });
  await get(); await get(); assert.equal(calls, 1);
  t += 101_000; await get(); assert.equal(calls, 2);
  await get(true); assert.equal(calls, 3);
});

test('verifier refuses to start without a client ID', () => {
  assert.throws(() => createVerifier({ clientId: '', getAllowedEmails: async () => [], getJwks: async () => [] }), /GOOGLE_CLIENT_ID/);
});
