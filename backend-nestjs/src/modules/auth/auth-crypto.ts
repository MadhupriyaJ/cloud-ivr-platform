import { createHash, createHmac, randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'crypto';
import { Logger } from '@nestjs/common';

/**
 * Password hashing, signed tokens and secrets for staff authentication.
 *
 * Built on Node's crypto only, like the Twilio integration: scrypt for
 * passwords and HS256 for access tokens. The JWT verifier accepts exactly
 * one algorithm (HS256) and one token type, so "alg: none" and
 * algorithm-confusion tokens are rejected outright.
 */

const logger = new Logger('AuthCrypto');

/* ───────────────────────────── secrets ───────────────────────────── */

let devSecret: string | null = null;

/**
 * Root signing secret (AUTH_JWT_SECRET, at least 32 characters).
 * Production refuses to run without one; development falls back to a random
 * per-process secret so sessions simply end on restart.
 */
export function rootSecret(): string {
  const configured = (process.env.AUTH_JWT_SECRET || '').trim();
  if (configured.length >= 32) return configured;
  if (isProduction()) {
    throw new Error('AUTH_JWT_SECRET must be set (32+ characters) in production.');
  }
  if (!devSecret) {
    devSecret = randomBytes(48).toString('base64url');
    logger.warn(
      configured
        ? 'AUTH_JWT_SECRET is shorter than 32 characters; using a random development secret instead.'
        : 'AUTH_JWT_SECRET is not set; using a random development secret (sessions end on restart).',
    );
  }
  return devSecret;
}

/** A separate key per purpose, so a token for one use can never verify as another. */
export function derivedKey(purpose: string): Buffer {
  return createHmac('sha256', rootSecret()).update(`ivr:${purpose}`).digest();
}

export function isProduction(): boolean {
  return (process.env.NODE_ENV || '').trim().toLowerCase() === 'production';
}

/* ───────────────────────────── random tokens ───────────────────────────── */

/** URL-safe random token (refresh tokens, reset tokens, tickets). */
export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString('base64url');
}

/** Hex SHA-256; only this is stored for refresh / reset tokens. */
export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

/* ───────────────────────────── passwords ───────────────────────────── */

/** OWASP scrypt profile: N=2^15 (32 MiB), r=8, p=3. */
const SCRYPT = { N: 1 << 15, r: 8, p: 3, keyLength: 64, saltBytes: 16 };

function scrypt(password: string, salt: Buffer, N: number, r: number, p: number, keyLength: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scryptCallback(password, salt, keyLength, { N, r, p, maxmem: 128 * N * r * 2 }, (error, key) =>
      error ? reject(error) : resolve(key),
    );
  });
}

/** `scrypt$N$r$p$salt$hash`, salt and hash base64url. */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(SCRYPT.saltBytes);
  const key = await scrypt(password, salt, SCRYPT.N, SCRYPT.r, SCRYPT.p, SCRYPT.keyLength);
  return ['scrypt', SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString('base64url'), key.toString('base64url')].join('$');
}

export async function verifyPassword(password: string, stored: string | null | undefined): Promise<boolean> {
  const parts = String(stored || '').split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [, n, r, p, saltText, hashText] = parts;
  const N = Number(n);
  const R = Number(r);
  const P = Number(p);
  // Refuse absurd parameters from a tampered row instead of burning memory.
  if (!Number.isInteger(N) || N < 1024 || N > 1 << 20 || !Number.isInteger(R) || R < 1 || R > 32 || !Number.isInteger(P) || P < 1 || P > 16) {
    return false;
  }
  const expected = Buffer.from(hashText, 'base64url');
  try {
    const actual = await scrypt(password, Buffer.from(saltText, 'base64url'), N, R, P, expected.length);
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

/** A hash to compare against when the user does not exist, so timing does not reveal it. */
let dummyHash: Promise<string> | null = null;
export function dummyPasswordHash(): Promise<string> {
  dummyHash ??= hashPassword(randomToken(16));
  return dummyHash;
}

/**
 * Staff password policy: 12+ characters, three of four character classes,
 * and not containing the email's local part.
 */
export function passwordProblems(password: string, email?: string): string[] {
  const problems: string[] = [];
  const value = String(password || '');
  if (value.length < 12) problems.push('Password must be at least 12 characters.');
  if (value.length > 128) problems.push('Password must be at most 128 characters.');
  const classes = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter((pattern) => pattern.test(value)).length;
  if (classes < 3) problems.push('Use at least three of: lowercase, uppercase, digits, symbols.');
  const local = String(email || '').split('@')[0]?.toLowerCase();
  if (local && local.length >= 3 && value.toLowerCase().includes(local)) {
    problems.push('Password must not contain your email name.');
  }
  return problems;
}

/* ───────────────────────────── JWT (HS256) ───────────────────────────── */

export type AccessTokenClaims = {
  sub: string;
  role: string;
  /** Refresh-token family (one per login); revoking it ends the session. */
  sid: string;
  typ: 'access';
  iat: number;
  exp: number;
  iss: string;
};

const ISSUER = 'cloud-ivr-platform';
const HEADER = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');

export function accessTokenTtlSeconds(): number {
  const raw = Number(process.env.AUTH_ACCESS_TOKEN_TTL_SECONDS);
  return Number.isFinite(raw) && raw >= 60 && raw <= 3600 ? raw : 900;
}

export function signAccessToken(
  input: { userId: string; role: string; sessionId: string },
  now = Date.now(),
): { token: string; expiresAt: number } {
  const iat = Math.floor(now / 1000);
  const claims: AccessTokenClaims = {
    sub: input.userId,
    role: input.role,
    sid: input.sessionId,
    typ: 'access',
    iat,
    exp: iat + accessTokenTtlSeconds(),
    iss: ISSUER,
  };
  const body = Buffer.from(JSON.stringify(claims)).toString('base64url');
  const signature = createHmac('sha256', derivedKey('access-token')).update(`${HEADER}.${body}`).digest('base64url');
  return { token: `${HEADER}.${body}.${signature}`, expiresAt: claims.exp * 1000 };
}

export type TokenVerification =
  | { ok: true; claims: AccessTokenClaims }
  | { ok: false; reason: 'malformed' | 'bad_signature' | 'expired' | 'invalid_claims' };

export function verifyAccessToken(token: string | null | undefined, now = Date.now()): TokenVerification {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) return { ok: false, reason: 'malformed' };
  const [header, body, signature] = parts;
  if (header !== HEADER) return { ok: false, reason: 'malformed' };

  const expected = createHmac('sha256', derivedKey('access-token')).update(`${header}.${body}`).digest('base64url');
  if (!safeEqual(signature, expected)) return { ok: false, reason: 'bad_signature' };

  let claims: AccessTokenClaims;
  try {
    claims = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    return { ok: false, reason: 'malformed' };
  }
  if (
    claims.typ !== 'access' ||
    claims.iss !== ISSUER ||
    typeof claims.sub !== 'string' ||
    typeof claims.sid !== 'string' ||
    typeof claims.role !== 'string' ||
    !Number.isFinite(claims.exp)
  ) {
    return { ok: false, reason: 'invalid_claims' };
  }
  if (claims.exp * 1000 <= now) return { ok: false, reason: 'expired' };
  return { ok: true, claims };
}

/* ───────────────────────────── short signed values ───────────────────────────── */

/**
 * `payload.expiry.signature` for values that must survive a round trip
 * through a third party (e.g. the Twilio media stream parameter).
 */
export function signValue(purpose: string, payload: string, ttlSeconds: number, now = Date.now()): string {
  const expiry = Math.floor(now / 1000) + ttlSeconds;
  const signature = createHmac('sha256', derivedKey(purpose)).update(`${payload}.${expiry}`).digest('base64url');
  return `${expiry}.${signature}`;
}

export function verifySignedValue(purpose: string, payload: string, token: string | null | undefined, now = Date.now()): boolean {
  const [expiryText, signature] = String(token || '').split('.');
  const expiry = Number(expiryText);
  if (!Number.isFinite(expiry) || !signature || expiry * 1000 <= now) return false;
  const expected = createHmac('sha256', derivedKey(purpose)).update(`${payload}.${expiry}`).digest('base64url');
  return safeEqual(signature, expected);
}
