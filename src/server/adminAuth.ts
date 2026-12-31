import crypto from 'node:crypto';
import { promisify } from 'node:util';

const scryptAsync = promisify(crypto.scrypt);

export const ADMIN_WORKSPACE_UID = 'admin_local_workspace';
export const ADMIN_WORKSPACE_EMAIL = 'admin@local';
export const ADMIN_WORKSPACE_NAME = 'Administrador';

const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;
const MAX_AUTH_ATTEMPTS_PER_WINDOW = 10;

interface AdminCredentialRecord {
  saltHex: string;
  hashHex: string;
  claimedAt: string;
}

interface AdminSessionRecord {
  uid: string;
  email: string;
  name: string;
  expiresAt: number;
}

let claimedCredential: AdminCredentialRecord | null = null;
const activeSessions = new Map<string, AdminSessionRecord>();
const authAttemptsByIp = new Map<string, number[]>();

function sha256Buffer(value: string): Buffer {
  return crypto.createHash('sha256').update(value, 'utf8').digest();
}

function sha256Hex(value: string): string {
  return sha256Buffer(value).toString('hex');
}

function getEnvAdminPassword(): string {
  return (process.env.ADMIN_PASSWORD ?? '').trim();
}

async function hashPasswordScrypt(password: string, saltHex?: string): Promise<{ saltHex: string; hashHex: string }> {
  const salt = saltHex ? Buffer.from(saltHex, 'hex') : crypto.randomBytes(16);
  const derived = (await scryptAsync(password, salt, 64)) as Buffer;
  return {
    saltHex: salt.toString('hex'),
    hashHex: derived.toString('hex'),
  };
}

function safeCompareBuffers(a: Buffer, b: Buffer): boolean {
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function getAdminAuthStatus(): {
  envConfigured: boolean;
  claimed: boolean;
  mode: 'env' | 'claimed' | 'setup';
} {
  const envConfigured = getEnvAdminPassword().length > 0;
  const claimed = claimedCredential !== null;
  return {
    envConfigured,
    claimed,
    mode: envConfigured ? 'env' : claimed ? 'claimed' : 'setup',
  };
}

export function checkAdminAuthRateLimit(ip: string): {
  allowed: boolean;
  retryAfterSeconds: number;
} {
  const key = ip || 'unknown';
  const now = Date.now();
  const recent = (authAttemptsByIp.get(key) ?? []).filter(
    (ts) => now - ts < RATE_LIMIT_WINDOW_MS,
  );
  if (recent.length >= MAX_AUTH_ATTEMPTS_PER_WINDOW) {
    const oldest = recent[0] ?? now;
    const retryAfterSeconds = Math.max(
      1,
      Math.ceil((RATE_LIMIT_WINDOW_MS - (now - oldest)) / 1000),
    );
    authAttemptsByIp.set(key, recent);
    return { allowed: false, retryAfterSeconds };
  }
  recent.push(now);
  authAttemptsByIp.set(key, recent);
  return { allowed: true, retryAfterSeconds: 0 };
}

export function clearAdminAuthRateLimit(ip: string): void {
  authAttemptsByIp.delete(ip || 'unknown');
}

export async function setupFirstRunAdminPassword(password: string): Promise<
  | { ok: true }
  | { ok: false; code: 'already_configured' | 'already_claimed' }
> {
  if (getEnvAdminPassword().length > 0) {
    return { ok: false, code: 'already_configured' };
  }
  if (claimedCredential !== null) {
    return { ok: false, code: 'already_claimed' };
  }
  const { saltHex, hashHex } = await hashPasswordScrypt(password);
  // Re-check atomically after async hash before committing.
  if (getEnvAdminPassword().length > 0) {
    return { ok: false, code: 'already_configured' };
  }
  if (claimedCredential !== null) {
    return { ok: false, code: 'already_claimed' };
  }
  claimedCredential = {
    saltHex,
    hashHex,
    claimedAt: new Date().toISOString(),
  };
  return { ok: true };
}

export async function verifyAdminPassword(password: string): Promise<boolean> {
  const envPass = getEnvAdminPassword();
  if (envPass.length > 0) {
    // Compare fixed-length SHA-256 digests so timing does not leak length.
    return safeCompareBuffers(sha256Buffer(password), sha256Buffer(envPass));
  }
  if (!claimedCredential) {
    return false;
  }
  const candidate = await hashPasswordScrypt(password, claimedCredential.saltHex);
  return safeCompareBuffers(
    Buffer.from(candidate.hashHex, 'hex'),
    Buffer.from(claimedCredential.hashHex, 'hex'),
  );
}

export function createAdminSession(): {
  token: string;
  expiresAt: string;
  user: {
    uid: string;
    email: string;
    displayName: string;
  };
} {
  const rawToken = `adm_${crypto.randomBytes(32).toString('base64url')}`;
  const tokenHash = sha256Hex(rawToken);
  const expiresAtMs = Date.now() + SESSION_TTL_MS;

  // Sweep expired sessions opportunistically.
  const now = Date.now();
  for (const [hash, rec] of activeSessions) {
    if (rec.expiresAt <= now) {
      activeSessions.delete(hash);
    }
  }

  activeSessions.set(tokenHash, {
    uid: ADMIN_WORKSPACE_UID,
    email: ADMIN_WORKSPACE_EMAIL,
    name: ADMIN_WORKSPACE_NAME,
    expiresAt: expiresAtMs,
  });

  return {
    token: rawToken,
    expiresAt: new Date(expiresAtMs).toISOString(),
    user: {
      uid: ADMIN_WORKSPACE_UID,
      email: ADMIN_WORKSPACE_EMAIL,
      displayName: ADMIN_WORKSPACE_NAME,
    },
  };
}

export function verifyAdminSessionToken(token: string): {
  uid: string;
  email: string;
  name: string;
} | null {
  if (!token || !token.startsWith('adm_')) {
    return null;
  }
  const tokenHash = sha256Hex(token);
  const session = activeSessions.get(tokenHash);
  if (!session) {
    return null;
  }
  if (session.expiresAt <= Date.now()) {
    activeSessions.delete(tokenHash);
    return null;
  }
  return {
    uid: session.uid,
    email: session.email,
    name: session.name,
  };
}

export function revokeAdminSessionToken(token: string): void {
  if (!token || !token.startsWith('adm_')) {
    return;
  }
  activeSessions.delete(sha256Hex(token));
}
