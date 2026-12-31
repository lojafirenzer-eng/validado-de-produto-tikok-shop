import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';
import { buildChromeExtensionZip } from '../src/server/extensionPackager.ts';

interface ChunkSubmitResult {
  totalChunks: number;
  succeeded: number;
  queued: number;
  failed: number;
  droppedEmptyRows: number;
  results: Array<{
    chunkIndex: number;
    idempotencyKey: string;
    status: number;
    queued: boolean;
    ok: boolean;
  }>;
}

async function loadSubmitItemsInChunks() {
  const buf = await buildChromeExtensionZip({
    apiBaseUrl: 'https://ais-dev-csp2ces6gju4fdbhojbhfp-467273287057.us-west1.run.app',
    tenantId: 'tnt_demo',
    shopId: 'shop_br',
    currency: 'BRL',
    timezone: 'America/Sao_Paulo',
  });
  const zip = await JSZip.loadAsync(buf);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chunked-submit-test-'));
  fs.writeFileSync(
    path.join(tmpDir, 'filterAndFlagBatch.js'),
    await zip.file('filterAndFlagBatch.js')!.async('string'),
    'utf8',
  );
  const chunkPath = path.join(tmpDir, 'chunkedSubmit.js');
  fs.writeFileSync(chunkPath, await zip.file('chunkedSubmit.js')!.async('string'), 'utf8');
  const mod = (await import(chunkPath)) as {
    submitItemsInChunks: (params: {
      shopId: string;
      metricDate: string;
      rows: Array<Record<string, unknown>>;
      chunkSize?: number;
      baseIdempotencyKey?: string;
      sendSingleChunk: (chunk: {
        metricDate: string;
        items: Array<Record<string, unknown>>;
        idempotencyKey: string;
        chunkIndex: number;
        totalChunks: number;
      }) => Promise<{ ok: boolean; status: number; queued?: boolean }>;
    }) => Promise<ChunkSubmitResult>;
  };
  return {
    submitItemsInChunks: mod.submitItemsInChunks,
    cleanup: () => fs.rmSync(tmpDir, { recursive: true, force: true }),
  };
}

describe('submitItemsInChunks', () => {
  it('fatia 505 SKUs em 3 chunks de até 250 com chaves determinísticas', async () => {
    const { submitItemsInChunks, cleanup } = await loadSubmitItemsInChunks();
    try {
      const rows = Array.from({ length: 505 }, (_, i) => ({
        external_sku_id: `SKU-${i + 1}`,
        product_title: `Item ${i + 1}`,
        observed_price: 49.9,
        stock_on_hand: 10,
      }));
      const sizes: number[] = [];
      const res = await submitItemsInChunks({
        shopId: 'shop_br',
        metricDate: '2026-12-30',
        rows,
        chunkSize: 250,
        sendSingleChunk: async (chunk) => {
          sizes.push(chunk.items.length);
          return { ok: true, status: 202 };
        },
      });

      expect(res.totalChunks).toBe(3);
      expect(res.succeeded).toBe(3);
      expect(res.queued).toBe(0);
      expect(res.failed).toBe(0);
      expect(sizes).toEqual([250, 250, 5]);
      expect(res.results.map((r) => r.idempotencyKey)).toEqual([
        'ext-shop_br-2026-12-30-c1of3',
        'ext-shop_br-2026-12-30-c2of3',
        'ext-shop_br-2026-12-30-c3of3',
      ]);
    } finally {
      cleanup();
    }
  });

  it('interrompe envio de chunks seguintes ao receber 401 ou 403', async () => {
    const { submitItemsInChunks, cleanup } = await loadSubmitItemsInChunks();
    try {
      const rows = Array.from({ length: 6 }, (_, i) => ({
        external_sku_id: `SKU-${i + 1}`,
        product_title: `Item ${i + 1}`,
        observed_price: 59.9,
      }));
      const called: number[] = [];
      const res = await submitItemsInChunks({
        shopId: 'shop_br',
        metricDate: '2026-12-30',
        rows,
        chunkSize: 2,
        sendSingleChunk: async (chunk) => {
          called.push(chunk.chunkIndex);
          if (chunk.chunkIndex === 1) return { ok: false, status: 401 };
          return { ok: true, status: 202 };
        },
      });

      expect(res.totalChunks).toBe(3);
      expect(called).toEqual([0, 1]);
      expect(res.succeeded).toBe(1);
      expect(res.failed).toBe(1);
      expect(res.results).toHaveLength(2);
    } finally {
      cleanup();
    }
  });
});
