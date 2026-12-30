// Verify a Google Sign-In ID token (RS256 JWT) with no dependencies.
// Checks signature (Google's published keys), issuer, audience (our client ID),
// expiry, verified email, and that the email is on the allowlist.

import { createPublicKey, verify } from 'node:crypto';

const ISSUERS = new Set(['accounts.google.com', 'https://accounts.google.com']);
const JWKS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
const SKEW_S = 60;

export class AuthError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

const b64json = s => JSON.parse(Buffer.from(s, 'base64url').toString('utf8'));

// Cache Google's keys for as long as their Cache-Control allows (≈ hours).
export function googleJwks({ fetchFn = fetch, now = Date.now } = {}) {
  let keys = null, expires = 0;
  return async (forceRefresh = false) => {
    if (!keys || forceRefresh || now() >= expires) {
      const res = await fetchFn(JWKS_URL);
      if (!res.ok) throw new Error(`JWKS fetch failed: ${res.status}`);
      const maxAge = /max-age=(\d+)/.exec(res.headers.get('cache-control') || '')?.[1];
      keys = (await res.json()).keys || [];
      expires = now() + (maxAge ? Number(maxAge) * 1000 : 3600_000);
    }
    return keys;
  };
}

export function createVerifier({ clientId, getAllowedEmails, getJwks, now = Date.now }) {
  if (!clientId) throw new Error('GOOGLE_CLIENT_ID is not set');
  return async authorization => {
    const m = /^Bearer\s+([\w-]+)\.([\w-]+)\.([\w-]+)$/.exec(authorization || '');
    if (!m) throw new AuthError(401, 'missing or malformed token');
    const [, h, p, sig] = m;

    let header, payload;
    try { header = b64json(h); payload = b64json(p); }
    catch { throw new AuthError(401, 'malformed token'); }
    if (header.alg !== 'RS256' || !header.kid) throw new AuthError(401, 'unexpected token algorithm');

    let jwk = (await getJwks()).find(k => k.kid === header.kid);
    if (!jwk) jwk = (await getJwks(true)).find(k => k.kid === header.kid); // Google rotated keys
    if (!jwk) throw new AuthError(401, 'unknown signing key');

    const ok = verify('RSA-SHA256', Buffer.from(`${h}.${p}`),
      createPublicKey({ key: jwk, format: 'jwk' }), Buffer.from(sig, 'base64url'));
    if (!ok) throw new AuthError(401, 'bad signature');

    const t = Math.floor(now() / 1000);
    if (!ISSUERS.has(payload.iss)) throw new AuthError(401, 'wrong issuer');
    if (payload.aud !== clientId) throw new AuthError(401, 'wrong audience');
    if (typeof payload.exp !== 'number' || payload.exp + SKEW_S < t) throw new AuthError(401, 'token expired');
    if (typeof payload.iat === 'number' && payload.iat - SKEW_S > t) throw new AuthError(401, 'token not yet valid');
    if (payload.email_verified !== true) throw new AuthError(403, 'email not verified');

    const email = String(payload.email || '').toLowerCase();
    const allowed = await getAllowedEmails();
    if (!email || !allowed.includes(email)) throw new AuthError(403, 'account not allowed');
    return { email };
  };
}
