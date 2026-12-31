import crypto from 'node:crypto';
import http from 'node:http';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createApiApp } from '../server.ts';
import { store } from '../src/server/store.ts';

function sha256(raw: string): string {
  return crypto.createHash('sha256').update(raw, 'utf8').digest('hex');
}

describe('Gate 1 & Gate 2: healthz, login cookie HMAC, ingestão assinada, idempotência e isolamento tenant', () => {
  let server: http.Server;
  let baseUrl = '';
  const prevAdminPassword = process.env.ADMIN_PASSWORD;
  const prevNodeEnv = process.env.NODE_ENV;
  const prevAllowExt = process.env.ALLOW_EXTENSION_ORIGIN;
  const prevSessionSecret = process.env.SESSION_SECRET;

  const ownerA = 'gate_owner_a';
  const ownerB = 'gate_owner_b';
  let tokenA = '';
  let tokenB = '';
  let tenantA = '';
  let shopA = '';
  let tenantB = '';
  let shopB = '';

  beforeAll(async () => {
    process.env.ADMIN_PASSWORD = 'GateTestPassword!2026';
    process.env.SESSION_SECRET = 'gate-hmac-secret-very-strong-2026';
    process.env.ALLOW_EXTENSION_ORIGIN = 'false';

    const nowIso = new Date().toISOString();
    const expIso = new Date(Date.now() + 86_400_000).toISOString();

    const bundleA = store.getOrCreateTenant(ownerA, 'a@example.com', 'Tenant A');
    tenantA = bundleA.profile.tenantId;
    shopA = bundleA.profile.shopId;
    tokenA = `tts_ext_${crypto.randomBytes(16).toString('hex')}`;
    store.registerToken(ownerA, {
      id: 'tok_gate_a',
      ownerId: ownerA,
      tenantId: tenantA,
      shopId: shopA,
      label: 'Gate Test A',
      tokenHash: sha256(tokenA),
      tokenPrefix: tokenA.slice(0, 16),
      scope: 'ingest:write',
      graceUntil: null,
      expiresAt: expIso,
      revokedAt: null,
      lastUsedAt: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    const bundleB = store.getOrCreateTenant(ownerB, 'b@example.com', 'Tenant B');
    tenantB = bundleB.profile.tenantId;
    shopB = bundleB.profile.shopId;
    tokenB = `tts_ext_${crypto.randomBytes(16).toString('hex')}`;
    store.registerToken(ownerB, {
      id: 'tok_gate_b',
      ownerId: ownerB,
      tenantId: tenantB,
      shopId: shopB,
      label: 'Gate Test B',
      tokenHash: sha256(tokenB),
      tokenPrefix: tokenB.slice(0, 16),
      scope: 'ingest:write',
      graceUntil: null,
      expiresAt: expIso,
      revokedAt: null,
      lastUsedAt: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    const app = createApiApp();
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') {
      throw new Error('Failed to bind test HTTP server');
    }
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterEach(() => {
    process.env.NODE_ENV = prevNodeEnv;
  });

  afterAll(async () => {
    process.env.ADMIN_PASSWORD = prevAdminPassword;
    process.env.NODE_ENV = prevNodeEnv;
    process.env.ALLOW_EXTENSION_ORIGIN = prevAllowExt;
    process.env.SESSION_SECRET = prevSessionSecret;
    if (server) {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    }
  });

  it('retorna JSON em /healthz e 404 JSON para rotas /api/* e /v1/* inexistentes', async () => {
    const health = await fetch(`${baseUrl}/healthz`);
    expect(health.status).toBe(200);
    expect(health.headers.get('content-type')).toContain('application/json');
    const healthBody = (await health.json()) as { status: string; timestamp: string };
    expect(healthBody.status).toBe('ok');
    expect(typeof healthBody.timestamp).toBe('string');

    const missApi = await fetch(`${baseUrl}/api/does-not-exist`);
    expect(missApi.status).toBe(404);
    expect(missApi.headers.get('content-type')).toContain('application/json');
    expect(await missApi.json()).toMatchObject({ error: 'api_route_not_found' });

    const missV1 = await fetch(`${baseUrl}/v1/does-not-exist`);
    expect(missV1.status).toBe(404);
    expect(missV1.headers.get('content-type')).toContain('application/json');
    expect(await missV1.json()).toMatchObject({ error: 'v1_route_not_found' });
  });

  it('emite cookie HMAC HttpOnly/Secure/SameSite=Lax (12h) em POST /api/auth/login e bloqueia CSRF cross-origin', async () => {
    process.env.NODE_ENV = 'production';

    const bad = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'wrong-password' }),
    });
    expect(bad.status).toBe(401);

    const ok = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: process.env.ADMIN_PASSWORD }),
    });
    expect(ok.status).toBe(200);
    const setCookie = ok.headers.get('set-cookie') ?? '';
    expect(setCookie).toContain('tts_admin_session=');
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('Secure');
    expect(setCookie).toContain('SameSite=Lax');
    expect(setCookie).toContain('Max-Age=43200');

    const cookiePair = setCookie.split(';')[0];

    // Cross-origin mutation with cookie must be rejected
    const csrfBlocked = await fetch(`${baseUrl}/api/products`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: cookiePair,
        Origin: 'https://evil.example.com',
      },
      body: JSON.stringify({ externalSkuId: 'BAD-1', title: 'Bad' }),
    });
    expect(csrfBlocked.status).toBe(403);
    expect(await csrfBlocked.json()).toMatchObject({ error: 'csrf_origin_mismatch' });

    // Same-origin GET with cookie works
    const stateOk = await fetch(`${baseUrl}/api/state`, {
      headers: { Cookie: cookiePair },
    });
    expect(stateOk.status).toBe(200);
  });

  it('valida SHA-256, escopo de tenant, 202 -> 200 duplicate_ignored -> 409 conflict e isola GET /v1/reports/daily', async () => {
    const metricDate = new Date().toISOString().slice(0, 10);
    const nowIso = new Date().toISOString();
    const idemKey = `gate-idem-${Date.now()}`;

    const basePayload = {
      contract_version: '1.0.0',
      ingestion_id: crypto.randomUUID(),
      sent_at: nowIso,
      source: {
        source_type: 'extension',
        capture_method: 'contract_test',
        extension_build: '0.6.0',
      },
      shop: {
        tenant_id: tenantA,
        shop_id: shopA,
        currency: 'BRL',
        timezone: 'America/Sao_Paulo',
      },
      window: {
        metric_date: metricDate,
        collected_at: nowIso,
        is_partial_day: false,
      },
      items: [
        {
          external_sku_id: 'SKU-GATE-ISO-A',
          product_title: 'Produto Exclusivo Tenant A',
          observed_price: 99.9,
          orders_count: 5,
          units_sold: 6,
          gross_revenue: 599.4,
          platform_fees_amount: 35.96,
          affiliate_comm_amount: 0,
          stock_on_hand: 50,
        },
      ],
    };

    const rawBody = JSON.stringify(basePayload);
    const validHash = sha256(rawBody);

    // 401 missing bearer
    const r401 = await fetch(`${baseUrl}/v1/ingest/tiktok-shop/daily-metrics`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: rawBody,
    });
    expect(r401.status).toBe(401);

    // 403 invalid bearer
    const r403Tok = await fetch(`${baseUrl}/v1/ingest/tiktok-shop/daily-metrics`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer tts_ext_invalid_token_value',
      },
      body: rawBody,
    });
    expect(r403Tok.status).toBe(403);

    // 422 sha256 mismatch
    const rSha = await fetch(`${baseUrl}/v1/ingest/tiktok-shop/daily-metrics`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${tokenA}`,
        'Idempotency-Key': idemKey,
        'X-Contract-Version': '1.0.0',
        'X-Content-SHA256': '0'.repeat(64),
      },
      body: rawBody,
    });
    expect(rSha.status).toBe(422);
    expect(await rSha.json()).toMatchObject({ error: 'sha256_mismatch' });

    // 403 cross-tenant scope mismatch (Token A trying to write into Tenant B)
    const crossTenantRaw = JSON.stringify({
      ...basePayload,
      shop: { ...basePayload.shop, tenant_id: tenantB, shop_id: shopB },
    });
    const rScope = await fetch(`${baseUrl}/v1/ingest/tiktok-shop/daily-metrics`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${tokenA}`,
        'Idempotency-Key': `${idemKey}-scope`,
        'X-Contract-Version': '1.0.0',
        'X-Content-SHA256': sha256(crossTenantRaw),
      },
      body: crossTenantRaw,
    });
    expect(rScope.status).toBe(403);
    expect(await rScope.json()).toMatchObject({ error: 'shop_scope_mismatch' });

    // 202 accepted on valid signed ingest
    const r202 = await fetch(`${baseUrl}/v1/ingest/tiktok-shop/daily-metrics`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${tokenA}`,
        'Idempotency-Key': idemKey,
        'X-Contract-Version': '1.0.0',
        'X-Content-SHA256': validHash,
      },
      body: rawBody,
    });
    expect(r202.status).toBe(202);
    const body202 = (await r202.json()) as { status: string; processed_items: number };
    expect(body202.status).toBe('accepted');
    expect(body202.processed_items).toBe(1);

    // 200 duplicate_ignored on exact replay
    const r200 = await fetch(`${baseUrl}/v1/ingest/tiktok-shop/daily-metrics`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${tokenA}`,
        'Idempotency-Key': idemKey,
        'X-Contract-Version': '1.0.0',
        'X-Content-SHA256': validHash,
      },
      body: rawBody,
    });
    expect(r200.status).toBe(200);
    expect(await r200.json()).toMatchObject({ status: 'duplicate_ignored' });

    // 409 conflict on same Idempotency-Key with different payload
    const conflictRaw = JSON.stringify({
      ...basePayload,
      window: { ...basePayload.window, is_partial_day: true },
    });
    const r409 = await fetch(`${baseUrl}/v1/ingest/tiktok-shop/daily-metrics`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${tokenA}`,
        'Idempotency-Key': idemKey,
        'X-Contract-Version': '1.0.0',
        'X-Content-SHA256': sha256(conflictRaw),
      },
      body: conflictRaw,
    });
    expect(r409.status).toBe(409);
    expect(await r409.json()).toMatchObject({ error: 'idempotency_key_payload_conflict' });

    // Wait briefly for post-commit decision worker to generate report for Tenant A
    let reportAOk = false;
    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setTimeout(r, 150));
      const repA = await fetch(`${baseUrl}/v1/reports/daily`, {
        headers: { Authorization: `Bearer ${tokenA}` },
      });
      if (repA.status === 200) {
        const jsonA = (await repA.json()) as {
          cards: Array<{ external_sku_id: string }>;
        };
        if (jsonA.cards.some((c) => c.external_sku_id === 'SKU-GATE-ISO-A')) {
          reportAOk = true;
          break;
        }
      }
    }
    expect(reportAOk).toBe(true);

    // Tenant B must never see Tenant A's report/SKUs
    const repB = await fetch(`${baseUrl}/v1/reports/daily`, {
      headers: { Authorization: `Bearer ${tokenB}` },
    });
    expect(repB.status).toBe(404);
  });
});
