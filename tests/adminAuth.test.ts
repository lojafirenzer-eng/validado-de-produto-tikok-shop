import { afterEach, describe, expect, it } from 'vitest';
import {
  checkAdminAuthRateLimit,
  clearAdminAuthRateLimit,
  createAdminSession,
  getAdminAuthStatus,
  revokeAdminSessionToken,
  setupFirstRunAdminPassword,
  verifyAdminPassword,
  verifyAdminSessionToken,
} from '../src/server/adminAuth.ts';

describe('adminAuth password-only login', () => {
  const originalEnv = process.env.ADMIN_PASSWORD;

  afterEach(() => {
    if (originalEnv === undefined) {
      delete process.env.ADMIN_PASSWORD;
    } else {
      process.env.ADMIN_PASSWORD = originalEnv;
    }
    clearAdminAuthRateLimit('127.0.0.9');
  });

  it('supports one-time first-run setup, rejects second claim, and respects env override', async () => {
    delete process.env.ADMIN_PASSWORD;
    expect(getAdminAuthStatus().mode).toBe('setup');

    const first = await setupFirstRunAdminPassword('MinhaSenhaForte123!');
    expect(first.ok).toBe(true);
    expect(getAdminAuthStatus().mode).toBe('claimed');

    const second = await setupFirstRunAdminPassword('OutraSenha456!');
    expect(second.ok).toBe(false);
    if (!second.ok) {
      expect(second.code).toBe('already_claimed');
    }

    expect(await verifyAdminPassword('MinhaSenhaForte123!')).toBe(true);
    expect(await verifyAdminPassword('errada')).toBe(false);

    // Env override supersedes claimed password immediately
    process.env.ADMIN_PASSWORD = 'EnvOverridePassword!';
    expect(getAdminAuthStatus().mode).toBe('env');
    expect(await verifyAdminPassword('MinhaSenhaForte123!')).toBe(false);
    expect(await verifyAdminPassword('EnvOverridePassword!')).toBe(true);
  });

  it('issues verifiable opaque bearer sessions and revokes them cleanly', () => {
    const session = createAdminSession();
    expect(session.token.startsWith('adm_')).toBe(true);
    expect(verifyAdminSessionToken(session.token)?.uid).toBe('admin_local_workspace');
    expect(verifyAdminSessionToken('adm_invalid_token')).toBeNull();

    revokeAdminSessionToken(session.token);
    expect(verifyAdminSessionToken(session.token)).toBeNull();
  });

  it('rate-limits repeated attempts from the same IP', () => {
    for (let i = 0; i < 10; i++) {
      expect(checkAdminAuthRateLimit('127.0.0.9').allowed).toBe(true);
    }
    const blocked = checkAdminAuthRateLimit('127.0.0.9');
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterSeconds).toBeGreaterThan(0);
  });
});
