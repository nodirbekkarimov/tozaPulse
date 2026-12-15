// Zero-dependency Google Identity Services ID token (JWT RS256) verification.

import { createPublicKey, createVerify } from 'node:crypto';

const GOOGLE_JWKS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
const VALID_ISSUERS = new Set(['https://accounts.google.com', 'accounts.google.com']);

function decodeJsonSegment(segment) {
  return JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'));
}

function parseMaxAge(cacheControl) {
  const match = /max-age=(\d+)/iu.exec(String(cacheControl || ''));
  return match ? Math.max(60, Number(match[1])) : 3600;
}

export function createGoogleTokenVerifier({ clientId, fetchImpl = fetch, jwksUrl = GOOGLE_JWKS_URL }) {
  if (!clientId) throw new Error('Google clientId is required');
  let cachedKeys = null;
  let expiresAt = 0;

  async function loadJwks(force = false) {
    const now = Date.now();
    if (!force && cachedKeys && now < expiresAt) return cachedKeys;
    const res = await fetchImpl(jwksUrl, { signal: AbortSignal.timeout(6000) });
    if (!res.ok) throw new Error('Failed to fetch Google JWKS: ' + res.status);
    const json = await res.json();
    if (!Array.isArray(json?.keys) || !json.keys.length) {
      throw new Error('Invalid Google JWKS response');
    }
    const maxAgeSec = parseMaxAge(res.headers?.get?.('cache-control'));
    cachedKeys = json.keys;
    expiresAt = now + maxAgeSec * 1000;
    return cachedKeys;
  }

  return async function verify(idToken, { nowSec = Math.floor(Date.now() / 1000) } = {}) {
    if (typeof idToken !== 'string') throw new Error('Missing ID token');
    const parts = idToken.split('.');
    if (parts.length !== 3) throw new Error('Malformed JWT');
    const [headerB64, payloadB64, sigB64] = parts;

    let header;
    let payload;
    try {
      header = decodeJsonSegment(headerB64);
      payload = decodeJsonSegment(payloadB64);
    } catch {
      throw new Error('Malformed JWT JSON');
    }

    if (header?.alg !== 'RS256' || typeof header?.kid !== 'string' || !header.kid) {
      throw new Error('Unsupported JWT algorithm or key id');
    }
    if (!VALID_ISSUERS.has(payload?.iss)) throw new Error('Invalid token issuer');
    if (payload?.aud !== clientId) throw new Error('Token audience mismatch');
    if (typeof payload?.exp !== 'number' || payload.exp <= nowSec - 60) throw new Error('Token expired');
    if (typeof payload?.sub !== 'string' || !payload.sub) throw new Error('Missing subject');
    if (typeof payload?.email !== 'string' || !payload.email.includes('@')) throw new Error('Missing email');
    if (payload?.email_verified !== true) throw new Error('Google email not verified');

    let keys = await loadJwks(false);
    let jwk = keys.find(k => k.kid === header.kid);
    if (!jwk) {
      keys = await loadJwks(true);
      jwk = keys.find(k => k.kid === header.kid);
    }
    if (!jwk) throw new Error('Unknown signing key');

    const publicKey = createPublicKey({ key: jwk, format: 'jwk' });
    const verifier = createVerify('RSA-SHA256');
    verifier.update(`${headerB64}.${payloadB64}`);
    verifier.end();
    const ok = verifier.verify(publicKey, Buffer.from(sigB64, 'base64url'));
    if (!ok) throw new Error('Invalid token signature');

    const email = payload.email.trim().toLowerCase();
    const rawName = typeof payload.name === 'string' && payload.name.trim()
      ? payload.name.trim()
      : email.split('@')[0];

    return {
      sub: payload.sub,
      email,
      fullName: rawName.slice(0, 80),
      picture: typeof payload.picture === 'string' ? payload.picture : null,
    };
  };
}
