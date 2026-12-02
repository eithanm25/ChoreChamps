import { createHmac, timingSafeEqual } from 'crypto';

const JWT_SECRET = process.env.JWT_SECRET ?? 'chorechamps-dev-secret-change-in-production';

// A weak/absent secret in production makes every session token forgeable — fail
// the deploy loudly rather than boot an insecure server.
if (process.env.NODE_ENV === 'production' && (!process.env.JWT_SECRET || JWT_SECRET.length < 32)) {
  throw new Error('JWT_SECRET must be set to a strong value (>=32 chars) in production');
}

/** Sessions expire after 30 days — long enough for a household app, but bounded
 * so a lost/stolen device or a stale browser session doesn't stay valid forever. */
const TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export interface AuthTokenPayload {
  userId: string;
  role: string;
  familyId: string | null;
}

function base64UrlEncode(value: string): string {
  return Buffer.from(value).toString('base64url');
}

function base64UrlDecode(value: string): string {
  return Buffer.from(value, 'base64url').toString('utf8');
}

/**
 * Minimal HMAC-signed token (JWT-shaped) without external jsonwebtoken dependency.
 */
export function signToken(payload: AuthTokenPayload): string {
  const header = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = base64UrlEncode(
    JSON.stringify({
      ...payload,
      iat: Date.now(),
      exp: Date.now() + TOKEN_TTL_MS,
    }),
  );
  const signature = createHmac('sha256', JWT_SECRET)
    .update(`${header}.${body}`)
    .digest('base64url');

  return `${header}.${body}.${signature}`;
}

export function verifyToken(token: string): AuthTokenPayload | null {
  const parts = token.split('.');
  if (parts.length !== 3) {
    return null;
  }

  const [header, body, signature] = parts;
  const expectedSignature = createHmac('sha256', JWT_SECRET)
    .update(`${header}.${body}`)
    .digest('base64url');

  // Constant-time comparison, so response timing reveals nothing about how
  // much of a forged signature matched.
  const given = Buffer.from(signature);
  const expected = Buffer.from(expectedSignature);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    return null;
  }

  try {
    const parsed = JSON.parse(base64UrlDecode(body)) as AuthTokenPayload & {
      iat?: number;
      exp?: number;
    };
    if (!parsed.userId || !parsed.role) {
      return null;
    }
    if (typeof parsed.exp === 'number' && Date.now() > parsed.exp) {
      return null;
    }
    return {
      userId: parsed.userId,
      role: parsed.role,
      familyId: parsed.familyId ?? null,
    };
  } catch {
    return null;
  }
}
