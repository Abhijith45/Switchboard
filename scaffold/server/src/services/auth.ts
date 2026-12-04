import { createHash, createPublicKey, createVerify, randomBytes, type KeyObject } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { config } from '../config.js';
import { getRedis } from '../redis.js';

export const SESSION_COOKIE_NAME = 'sb_session';
const OIDC_STATE_TTL_SECONDS = 300;
const SESSION_TTL_SECONDS = 86_400;
const OIDC_HTTP_TIMEOUT_MS = 5000;

export interface WorkspaceMembership {
  id: string;
  role: 'admin' | 'agent';
}

export interface SessionUser {
  sub: string;
  name: string;
  email: string;
  workspaces: WorkspaceMembership[];
}

interface OidcDiscovery {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
}

interface JwkItem {
  kty: string;
  kid?: string;
  use?: string;
  alg?: string;
  n?: string;
  e?: string;
}

let cachedDiscovery: OidcDiscovery | undefined;
const jwksCache = new Map<string, KeyObject>();

async function fetchJsonWithTimeout<T>(url: string, init?: RequestInit): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), OIDC_HTTP_TIMEOUT_MS);
  try {
    const res = await fetch(url, { ...init, signal: controller.signal });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`OIDC HTTP ${res.status} from ${url}: ${body.slice(0, 200)}`);
    }
    return (await res.json()) as T;
  } finally {
    clearTimeout(timer);
  }
}

async function getDiscovery(forceRefresh = false): Promise<OidcDiscovery> {
  if (!cachedDiscovery || forceRefresh) {
    const issuerBase = config.oidc.issuer.replace(/\/+$/, '');
    cachedDiscovery = await fetchJsonWithTimeout<OidcDiscovery>(
      `${issuerBase}/.well-known/openid-configuration`
    );
  }
  return cachedDiscovery;
}

async function getSigningKey(kid: string, forceRefresh = false): Promise<KeyObject | undefined> {
  if (!forceRefresh && jwksCache.has(kid)) {
    return jwksCache.get(kid);
  }
  const discovery = await getDiscovery(forceRefresh);
  const jwks = await fetchJsonWithTimeout<{ keys?: JwkItem[] }>(discovery.jwks_uri);
  jwksCache.clear();
  for (const key of jwks.keys ?? []) {
    if (key.kty === 'RSA' && typeof key.kid === 'string') {
      const keyObj = createPublicKey({
        key: { kty: key.kty, n: key.n, e: key.e },
        format: 'jwk',
      });
      jwksCache.set(key.kid, keyObj);
    }
  }
  return jwksCache.get(kid);
}

async function verifyIdToken(idToken: string, expectedNonce: string): Promise<SessionUser> {
  const parts = idToken.split('.');
  if (parts.length !== 3) {
    throw new Error('Malformed id_token JWT');
  }
  const [headerB64, payloadB64, sigB64] = parts;
  const header = JSON.parse(Buffer.from(headerB64, 'base64url').toString('utf8')) as {
    alg?: unknown;
    kid?: unknown;
  };
  if (header.alg !== 'RS256' || typeof header.kid !== 'string' || !header.kid) {
    throw new Error('Unsupported id_token header');
  }

  let publicKey = await getSigningKey(header.kid, false);
  if (!publicKey) {
    // IdP generates a fresh signing keypair on restart; refresh JWKS once on miss.
    publicKey = await getSigningKey(header.kid, true);
  }
  if (!publicKey) {
    throw new Error(`Unknown id_token kid: ${header.kid}`);
  }

  const verifier = createVerify('RSA-SHA256');
  verifier.update(`${headerB64}.${payloadB64}`);
  verifier.end();
  const validSig = verifier.verify(publicKey, Buffer.from(sigB64, 'base64url'));
  if (!validSig) {
    throw new Error('Invalid id_token signature');
  }

  const claims = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as {
    iss?: unknown;
    aud?: unknown;
    sub?: unknown;
    exp?: unknown;
    nonce?: unknown;
    name?: unknown;
    email?: unknown;
    workspaces?: unknown;
  };

  const nowSec = Math.floor(Date.now() / 1000);
  const audValid =
    claims.aud === config.oidc.clientId ||
    (Array.isArray(claims.aud) && claims.aud.includes(config.oidc.clientId));

  if (claims.iss !== config.oidc.issuer) throw new Error('Invalid id_token iss');
  if (!audValid) throw new Error('Invalid id_token aud');
  if (typeof claims.exp !== 'number' || claims.exp <= nowSec) throw new Error('Expired id_token');
  if (claims.nonce !== expectedNonce) throw new Error('Invalid id_token nonce');
  if (typeof claims.sub !== 'string' || !claims.sub) throw new Error('Missing id_token sub');
  if (!Array.isArray(claims.workspaces)) throw new Error('Missing id_token workspaces');

  const workspaces: WorkspaceMembership[] = claims.workspaces
    .filter(
      (w): w is { id: string; role: string } =>
        Boolean(w) &&
        typeof w === 'object' &&
        typeof (w as { id?: unknown }).id === 'string' &&
        typeof (w as { role?: unknown }).role === 'string'
    )
    .map((w) => ({
      id: w.id,
      role: w.role === 'admin' ? 'admin' : 'agent',
    }));

  return {
    sub: claims.sub,
    name: typeof claims.name === 'string' ? claims.name : claims.sub,
    email: typeof claims.email === 'string' ? claims.email : '',
    workspaces,
  };
}

/** Parses an HTTP Cookie header string into a key-value map. */
export function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const rawVal = part.slice(idx + 1).trim();
    try {
      out[key] = decodeURIComponent(rawVal);
    } catch {
      out[key] = rawVal;
    }
  }
  return out;
}

/** Reads the authenticated session from Redis given a Cookie header, or returns null. */
export async function getSessionFromCookieHeader(
  cookieHeader: string | undefined
): Promise<{ sid: string; user: SessionUser } | null> {
  const cookies = parseCookies(cookieHeader);
  const sid = cookies[SESSION_COOKIE_NAME];
  if (!sid || !/^[0-9a-f]{32,128}$/i.test(sid)) return null;

  const raw = await getRedis().get(`sess:${sid}`);
  if (!raw) return null;

  try {
    const user = JSON.parse(raw) as SessionUser;
    if (!user || typeof user.sub !== 'string' || !Array.isArray(user.workspaces)) return null;
    return { sid, user };
  } catch {
    return null;
  }
}

export async function getSessionFromRequest(
  req: IncomingMessage
): Promise<{ sid: string; user: SessionUser } | null> {
  return getSessionFromCookieHeader(req.headers.cookie);
}

/** Builds the IdP authorization URL and persists PKCE state in Redis. */
export async function createLoginRedirectUrl(): Promise<string> {
  const discovery = await getDiscovery();
  const state = randomBytes(16).toString('base64url');
  const nonce = randomBytes(16).toString('base64url');
  const codeVerifier = randomBytes(32).toString('base64url');
  const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url');

  await getRedis().set(
    `oidc:state:${state}`,
    JSON.stringify({ codeVerifier, nonce }),
    'EX',
    OIDC_STATE_TTL_SECONDS
  );

  const url = new URL(discovery.authorization_endpoint);
  url.searchParams.set('client_id', config.oidc.clientId);
  // Always use configured redirect_uri so 127.0.0.1 vs localhost requests match IdP registration.
  url.searchParams.set('redirect_uri', config.oidc.redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', 'openid profile email');
  url.searchParams.set('code_challenge', codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('state', state);
  url.searchParams.set('nonce', nonce);
  return url.toString();
}

/** Exchanges authorization code, validates id_token, and creates a Redis session. */
export async function handleOidcCallback(code: string, state: string): Promise<string> {
  const rawState = await getRedis().getdel(`oidc:state:${state}`);
  if (!rawState) {
    throw new Error('invalid_or_expired_state');
  }

  const saved = JSON.parse(rawState) as { codeVerifier: string; nonce: string };
  const discovery = await getDiscovery();

  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    redirect_uri: config.oidc.redirectUri,
    code_verifier: saved.codeVerifier,
    client_id: config.oidc.clientId,
    client_secret: config.oidc.clientSecret,
  });

  const tokenRes = await fetchJsonWithTimeout<{ id_token?: unknown }>(discovery.token_endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });

  if (typeof tokenRes.id_token !== 'string' || !tokenRes.id_token) {
    throw new Error('missing_id_token');
  }

  const user = await verifyIdToken(tokenRes.id_token, saved.nonce);
  const sid = randomBytes(32).toString('hex');
  await getRedis().set(`sess:${sid}`, JSON.stringify(user), 'EX', SESSION_TTL_SECONDS);
  return sid;
}

/** Deletes a Redis session on logout. */
export async function destroySession(sid: string): Promise<void> {
  await getRedis().del(`sess:${sid}`);
}
