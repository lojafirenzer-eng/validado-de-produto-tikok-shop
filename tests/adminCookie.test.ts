import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearAdminSessionCookie,
  issueAdminSessionCookie,
  verifyAdminSessionFromCookieHeader,
  type AdminCookieConfig,
} from '../src/auth/adminCookie.ts';

function extractCookieHeader(setCookieHeader: string): string {
  return setCookieHeader.split(';')[0] ?? '';
}

describe('adminCookie HMAC serverless', () => {
  const baseConfig: AdminCookieConfig = {
    activeKeyId: 'k2027_01',
    keysById: {
      k2027_01: 'segredo-novo-super-forte-2027',
      k2026_12: 'segredo-anterior-2026',
    },
    isProduction: true,
  };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-31T12:00:00.000Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('emite cookie HttpOnly, Secure e SameSite=Lax em produção e valida sessão ativa', () => {
    const { cookieHeader, expiresAt } = issueAdminSessionCookie('operator_admin', baseConfig);

    expect(cookieHeader).toContain('tts_admin_session=');
    expect(cookieHeader).toContain('Path=/');
    expect(cookieHeader).toContain('HttpOnly');
    expect(cookieHeader).toContain('SameSite=Lax');
    expect(cookieHeader).toContain('Secure');
    expect(cookieHeader).toContain('Max-Age=43200');
    expect(expiresAt).toBe('2027-01-01T00:00:00.000Z');

    const parsed = verifyAdminSessionFromCookieHeader(
      `other=1; ${extractCookieHeader(cookieHeader)}; theme=dark`,
      baseConfig,
    );

    expect(parsed).toEqual({
      sub: 'operator_admin',
      role: 'admin',
      iat: Math.floor(Date.parse('2026-12-31T12:00:00.000Z') / 1000),
      exp: Math.floor(Date.parse('2027-01-01T00:00:00.000Z') / 1000),
    });
  });

  it('omite Secure quando isProduction=false (desenvolvimento local)', () => {
    const { cookieHeader } = issueAdminSessionCookie('admin', {
      ...baseConfig,
      isProduction: false,
    });

    expect(cookieHeader).not.toContain('Secure');
    expect(cookieHeader).toContain('HttpOnly');
  });

  it('aceita cookie assinado pela chave anterior durante rotação e rejeita após revogação', () => {
    const legacyConfig: AdminCookieConfig = {
      activeKeyId: 'k2026_12',
      keysById: { k2026_12: 'segredo-anterior-2026' },
      isProduction: true,
    };

    const { cookieHeader } = issueAdminSessionCookie('admin', legacyConfig);
    const headerValue = extractCookieHeader(cookieHeader);

    const duringRotation = verifyAdminSessionFromCookieHeader(headerValue, baseConfig);
    expect(duringRotation?.sub).toBe('admin');

    const revokedConfig: AdminCookieConfig = {
      activeKeyId: 'k2027_01',
      keysById: { k2027_01: 'segredo-novo-super-forte-2027' },
      isProduction: true,
    };
    expect(verifyAdminSessionFromCookieHeader(headerValue, revokedConfig)).toBeNull();
  });

  it('expira exatamente após 12 horas (43200s)', () => {
    const { cookieHeader } = issueAdminSessionCookie('admin', baseConfig);
    const headerValue = extractCookieHeader(cookieHeader);

    vi.advanceTimersByTime(12 * 60 * 60 * 1000 - 1000);
    expect(verifyAdminSessionFromCookieHeader(headerValue, baseConfig)?.sub).toBe('admin');

    vi.advanceTimersByTime(2000);
    expect(verifyAdminSessionFromCookieHeader(headerValue, baseConfig)).toBeNull();
  });

  it('rejeita assinatura adulterada, formato inválido e cookie ausente', () => {
    const { cookieHeader } = issueAdminSessionCookie('admin', baseConfig);
    const headerValue = extractCookieHeader(cookieHeader);

    const parts = headerValue.split('.');
    const tampered = `${parts[0]}.${parts[1]}.assinatura_invalida`;

    expect(verifyAdminSessionFromCookieHeader(undefined, baseConfig)).toBeNull();
    expect(verifyAdminSessionFromCookieHeader('tts_admin_session=malformed', baseConfig)).toBeNull();
    expect(verifyAdminSessionFromCookieHeader(tampered, baseConfig)).toBeNull();
  });

  it('gera cabeçalho de logout com Max-Age=0', () => {
    const cleared = clearAdminSessionCookie(true);
    expect(cleared).toContain('tts_admin_session=;');
    expect(cleared).toContain('Max-Age=0');
    expect(cleared).toContain('HttpOnly');
    expect(cleared).toContain('Secure');
  });
});
