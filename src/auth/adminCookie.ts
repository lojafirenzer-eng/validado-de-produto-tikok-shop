import crypto from 'node:crypto';

export const ADMIN_COOKIE_NAME = 'tts_admin_session';
export const ADMIN_COOKIE_TTL_SECONDS = 12 * 60 * 60; // 12 horas

export interface AdminSessionPayload {
  sub: string;
  role: 'admin';
  iat: number;
  exp: number;
}

export interface AdminCookieConfig {
  activeKeyId: string;
  keysById: Record<string, string>;
  isProduction: boolean;
}

const EPHEMERAL_COOKIE_SECRET = crypto.randomBytes(32).toString('base64url');

function b64url(input: string | Buffer): string {
  return Buffer.from(input).toString('base64url');
}

function sign(secret: string, keyId: string, payloadB64: string): string {
  return crypto
    .createHmac('sha256', secret)
    .update(`${keyId}.${payloadB64}`, 'utf8')
    .digest('base64url');
}

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length === 0 || bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function resolveAdminCookieConfig(
  env: NodeJS.ProcessEnv = process.env,
  options?: { isSecureRequest?: boolean },
): AdminCookieConfig {
  const activeKeyId = (env.SESSION_SECRET_KEY_ID ?? 'k_active').trim() || 'k_active';
  const prevKeyId = (env.SESSION_SECRET_PREV_KEY_ID ?? 'k_prev').trim() || 'k_prev';

  const activeSecret =
    (env.SESSION_SECRET ?? '').trim() ||
    (env.ADMIN_SESSION_SECRET ?? '').trim() ||
    (env.ADMIN_PASSWORD ?? '').trim() ||
    EPHEMERAL_COOKIE_SECRET;

  const keysById: Record<string, string> = {
    [activeKeyId]: activeSecret,
  };

  const prevSecret = (env.SESSION_SECRET_PREV ?? '').trim();
  if (prevSecret && prevKeyId !== activeKeyId) {
    keysById[prevKeyId] = prevSecret;
  }

  const isProduction =
    env.NODE_ENV === 'production' ||
    Boolean(env.VERCEL) ||
    Boolean(options?.isSecureRequest);

  return { activeKeyId, keysById, isProduction };
}

export function issueAdminSessionCookie(
  actor: string,
  config: AdminCookieConfig,
): { cookieHeader: string; expiresAt: string } {
  const secret = config.keysById[config.activeKeyId];
  if (!secret) {
    throw new Error(`missing_admin_session_secret:${config.activeKeyId}`);
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const expSec = nowSec + ADMIN_COOKIE_TTL_SECONDS;
  const payload: AdminSessionPayload = {
    sub: actor,
    role: 'admin',
    iat: nowSec,
    exp: expSec,
  };

  const payloadB64 = b64url(JSON.stringify(payload));
  const sig = sign(secret, config.activeKeyId, payloadB64);
  const token = `${config.activeKeyId}.${payloadB64}.${sig}`;

  const attrs = [
    `${ADMIN_COOKIE_NAME}=${token}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${ADMIN_COOKIE_TTL_SECONDS}`,
  ];
  if (config.isProduction) attrs.push('Secure');

  return {
    cookieHeader: attrs.join('; '),
    expiresAt: new Date(expSec * 1000).toISOString(),
  };
}

export function clearAdminSessionCookie(isProduction: boolean): string {
  const attrs = [`${ADMIN_COOKIE_NAME}=`, 'Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=0'];
  if (isProduction) attrs.push('Secure');
  return attrs.join('; ');
}

export function verifyAdminSessionFromCookieHeader(
  cookieHeader: string | undefined,
  config: AdminCookieConfig,
): AdminSessionPayload | null {
  if (!cookieHeader) return null;

  const match = cookieHeader
    .split(';')
    .map((p) => p.trim())
    .find((p) => p.startsWith(`${ADMIN_COOKIE_NAME}=`));

  if (!match) return null;
  const rawToken = match.slice(ADMIN_COOKIE_NAME.length + 1);
  const parts = rawToken.split('.');
  if (parts.length !== 3) return null;

  const [keyId, payloadB64, providedSig] = parts;
  const secret = config.keysById[keyId];
  if (!secret) return null;

  const expectedSig = sign(secret, keyId, payloadB64);
  if (!safeEqual(providedSig, expectedSig)) return null;

  try {
    const parsed = JSON.parse(
      Buffer.from(payloadB64, 'base64url').toString('utf8'),
    ) as AdminSessionPayload;
    const nowSec = Math.floor(Date.now() / 1000);
    if (
      !parsed ||
      typeof parsed.sub !== 'string' ||
      !parsed.sub ||
      parsed.role !== 'admin' ||
      typeof parsed.exp !== 'number' ||
      parsed.exp <= nowSec
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}
