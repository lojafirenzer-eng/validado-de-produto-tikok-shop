import crypto from 'node:crypto';
import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApiApp } from '../server.ts';
import { computeMathSnapshot, evaluateGuardrails } from '../src/server/decisionEngine.ts';
import { store } from '../src/server/store.ts';
import type { CostProfile, DailyMetric } from '../src/types/domain.ts';

function sha256(raw: string): string {
  return crypto.createHash('sha256').update(raw, 'utf8').digest('hex');
}

function makeMetric(overrides: Partial<DailyMetric> & { metricDate: string }): DailyMetric {
  return {
    id: `dm_${overrides.metricDate}`,
    ownerId: 'owner_phase',
    productId: 'prod_phase',
    sourceType: 'extension',
    schemaVersion: '1.0.0',
    collectedAt: `${overrides.metricDate}T12:00:00.000Z`,
    ordersCount: 10,
    unitsSold: 10,
    grossRevenue: 1000,
    observedPrice: 100,
    cancellationsCount: 0,
    refundsAmount: 250, // 25% refund rate > 12%
    platformFeesAmount: 60,
    affiliateCommAmount: 0,
    visits: 200,
    views: 500,
    conversionRate: 0.05,
    organicRevenue: 500,
    paidRevenue: 500,
    adSpend: 100,
    stockOnHand: 200,
    isComplete: true,
    missingFields: [],
    rawPayloadHash: 'hash',
    createdAt: `${overrides.metricDate}T12:00:00.000Z`,
    updatedAt: `${overrides.metricDate}T12:00:00.000Z`,
    ...overrides,
  };
}

const sampleCost: CostProfile = {
  id: 'cost_1',
  ownerId: 'owner_phase',
  productId: 'prod_phase',
  validFrom: '2026-01-01',
  validTo: null,
  unitCogs: 30,
  packagingCost: 3,
  fixedOverheadPerUnit: 2,
  taxRate: 0.06,
  returnProvisionRate: 0.03,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

describe('Guardrails por fase (Fase 1 preço/ROW-N e Fase 4 completude/run_date)', () => {
  let server: http.Server;
  let baseUrl = '';
  let token = '';
  let tenantId = '';
  let shopId = '';

  beforeAll(async () => {
    const owner = 'phase_guard_owner';
    const nowIso = new Date().toISOString();
    const expIso = new Date(Date.now() + 86_400_000).toISOString();
    const bundle = store.getOrCreateTenant(owner, 'phase@example.com', 'Phase Tenant');
    tenantId = bundle.profile.tenantId;
    shopId = bundle.profile.shopId;
    token = `tts_ext_${crypto.randomBytes(16).toString('hex')}`;
    store.registerToken(owner, {
      id: 'tok_phase_guard',
      ownerId: owner,
      tenantId,
      shopId,
      label: 'Phase Guard Test',
      tokenHash: sha256(token),
      tokenPrefix: token.slice(0, 16),
      scope: 'ingest:write',
      graceUntil: null,
      expiresAt: expIso,
      revokedAt: null,
      lastUsedAt: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    server = http.createServer(createApiApp());
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Bind failed');
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    if (server) {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    }
  });

  it('rejeita preço fora de faixa (> R$ 100.000) com 422 e trava ROW-N com block_incomplete_data', async () => {
    const today = new Date().toISOString().slice(0, 10);
    const nowIso = new Date().toISOString();

    const badPriceRaw = JSON.stringify({
      contract_version: '1.0.0',
      ingestion_id: crypto.randomUUID(),
      sent_at: nowIso,
      source: { source_type: 'extension', capture_method: 'phase1_test' },
      shop: { tenant_id: tenantId, shop_id: shopId, currency: 'BRL', timezone: 'America/Sao_Paulo' },
      window: { metric_date: today, collected_at: nowIso, is_partial_day: false },
      items: [
        {
          external_sku_id: 'SKU-OK-1',
          product_title: 'Produto Teste',
          observed_price: 1736373629406643500,
          stock_on_hand: 10,
        },
      ],
    });

    const badRes = await fetch(`${baseUrl}/v1/ingest/tiktok-shop/daily-metrics`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        'Idempotency-Key': `phase1-badprice-${Date.now()}`,
        'X-Contract-Version': '1.0.0',
        'X-Content-SHA256': sha256(badPriceRaw),
      },
      body: badPriceRaw,
    });
    expect(badRes.status).toBe(422);
    expect(await badRes.json()).toMatchObject({ error: 'invalid_payload' });

    const rowPlaceholderRaw = JSON.stringify({
      contract_version: '1.0.0',
      ingestion_id: crypto.randomUUID(),
      sent_at: nowIso,
      source: { source_type: 'extension', capture_method: 'phase1_test' },
      shop: { tenant_id: tenantId, shop_id: shopId, currency: 'BRL', timezone: 'America/Sao_Paulo' },
      window: { metric_date: today, collected_at: nowIso, is_partial_day: false },
      items: [
        {
          external_sku_id: 'ROW-1',
          product_title: 'Produto 1',
          observed_price: 99.9,
          platform_fees_amount: 5,
          affiliate_comm_amount: 0,
          stock_on_hand: 10,
        },
      ],
    });

    const rowRes = await fetch(`${baseUrl}/v1/ingest/tiktok-shop/daily-metrics`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        'Idempotency-Key': `phase1-row-${Date.now()}`,
        'X-Contract-Version': '1.0.0',
        'X-Content-SHA256': sha256(rowPlaceholderRaw),
      },
      body: rowPlaceholderRaw,
    });
    expect(rowRes.status).toBe(202);
    const body = (await rowRes.json()) as {
      results: Array<{ is_complete: boolean; engine_lock: string | null; missing_fields: string[] }>;
    };
    expect(body.results[0].is_complete).toBe(false);
    expect(body.results[0].engine_lock).toBe('block_incomplete_data');
    expect(body.results[0].missing_fields).toContain('external_sku_id');
  });

  it('bloqueia decisão em dados incompletos antes de disparar pause_ads_guardrail', () => {
    const incompleteMetrics = [
      makeMetric({ metricDate: '2026-12-01', isComplete: false, missingFields: ['platform_fees_amount'] }),
      makeMetric({ metricDate: '2026-12-02' }),
      makeMetric({ metricDate: '2026-12-03' }),
      makeMetric({ metricDate: '2026-12-04' }),
      makeMetric({ metricDate: '2026-12-05' }),
    ];
    const snapIncomplete = computeMathSnapshot(incompleteMetrics, sampleCost);
    const guardIncomplete = evaluateGuardrails(incompleteMetrics, sampleCost, snapIncomplete);
    expect(guardIncomplete.passed).toBe(false);
    expect(guardIncomplete.forcedAction).toBe('block_incomplete_data');

    const completeMetrics = [
      makeMetric({ metricDate: '2026-12-01' }),
      makeMetric({ metricDate: '2026-12-02' }),
      makeMetric({ metricDate: '2026-12-03' }),
      makeMetric({ metricDate: '2026-12-04' }),
      makeMetric({ metricDate: '2026-12-05' }),
    ];
    const snapComplete = computeMathSnapshot(completeMetrics, sampleCost);
    const guardComplete = evaluateGuardrails(completeMetrics, sampleCost, snapComplete);
    expect(guardComplete.passed).toBe(false);
    expect(guardComplete.forcedAction).toBe('pause_ads_guardrail');
  });

  it('mantém exatamente 1 decisionRun por runDate em store.recordRun', () => {
    const owner = 'phase_guard_dedupe';
    store.getOrCreateTenant(owner, 'dedupe@example.com', 'Dedupe');
    const makeRun = (id: string) => ({
      id,
      ownerId: owner,
      runDate: '2026-12-30',
      engineVersion: 'engine-1.0.0',
      modelVersion: 'gemini',
      status: 'completed' as const,
      productsEvaluated: 1,
      startedAt: '2026-12-30T10:00:00.000Z',
      finishedAt: '2026-12-30T10:00:05.000Z',
      createdAt: '2026-12-30T10:00:00.000Z',
    });

    store.recordRun(owner, makeRun('run_first'));
    store.recordRun(owner, makeRun('run_second'));

    const bundle = store.getBundle(owner)!;
    const sameDate = bundle.decisionRuns.filter((r) => r.runDate === '2026-12-30');
    expect(sameDate).toHaveLength(1);
    expect(sameDate[0].id).toBe('run_second');
  });
});
