import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';
import { buildChromeExtensionZip } from '../src/server/extensionPackager.ts';

interface SanitizedItem {
  external_sku_id: string;
  product_title: string;
  observed_price: number;
  stock_on_hand?: number | null;
  field_flags: {
    missing_fields: string[];
    estimated_fields: string[];
  };
}

interface SanitizedBatchResult {
  items: SanitizedItem[];
  droppedEmptyRows: number;
  truncatedCount: number;
  quarantinedCount: number;
}

async function loadSanitizeItemsForIngest() {
  const buf = await buildChromeExtensionZip({
    apiBaseUrl: 'https://ais-dev-csp2ces6gju4fdbhojbhfp-467273287057.us-west1.run.app',
    tenantId: 'tnt_demo',
    shopId: 'shop_br',
    currency: 'BRL',
    timezone: 'America/Sao_Paulo',
  });
  const zip = await JSZip.loadAsync(buf);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sanitize-items-test-'));
  const filePath = path.join(tmpDir, 'filterAndFlagBatch.js');
  fs.writeFileSync(filePath, await zip.file('filterAndFlagBatch.js')!.async('string'), 'utf8');
  const mod = (await import(filePath)) as {
    sanitizeItemsForIngest: (
      rows: Array<Record<string, unknown>>,
      options?: { maxItems?: number },
    ) => SanitizedBatchResult;
  };
  return {
    sanitizeItemsForIngest: mod.sanitizeItemsForIngest,
    cleanup: () => fs.rmSync(tmpDir, { recursive: true, force: true }),
  };
}

describe('sanitizeItemsForIngest', () => {
  it('descarta linhas totalmente vazias ou com placeholders sem preço', async () => {
    const { sanitizeItemsForIngest, cleanup } = await loadSanitizeItemsForIngest();
    try {
      const res = sanitizeItemsForIngest([
        { external_sku_id: '', product_title: '', observed_price: 0 },
        { external_sku_id: 'ROW-1', product_title: 'Produto 1', observed_price: null },
      ]);

      expect(res.items).toHaveLength(0);
      expect(res.droppedEmptyRows).toBe(2);
      expect(res.quarantinedCount).toBe(0);
    } finally {
      cleanup();
    }
  });

  it('mantém SKU válido, marca quarentena quando falta estoque e preserva itens completos', async () => {
    const { sanitizeItemsForIngest, cleanup } = await loadSanitizeItemsForIngest();
    try {
      const res = sanitizeItemsForIngest([
        {
          external_sku_id: 'SKU-001',
          product_title: 'Fone Bluetooth',
          observed_price: 99.9,
          stock_on_hand: 25,
        },
        {
          external_sku_id: 'SKU-002',
          product_title: 'Cabo USB-C',
          observed_price: 29.9,
          stock_on_hand: null,
        },
      ]);

      expect(res.droppedEmptyRows).toBe(0);
      expect(res.items).toHaveLength(2);
      expect(res.items[0].field_flags.missing_fields).toEqual([]);
      expect(res.items[1].field_flags.missing_fields).toEqual(['stock_on_hand']);
      expect(res.quarantinedCount).toBe(1);
    } finally {
      cleanup();
    }
  });

  it('trunca payloads acima de options.maxItems e reporta truncatedCount', async () => {
    const { sanitizeItemsForIngest, cleanup } = await loadSanitizeItemsForIngest();
    try {
      const rows = Array.from({ length: 5 }, (_, idx) => ({
        external_sku_id: `SKU-10${idx + 1}`,
        product_title: `Produto Real ${idx + 1}`,
        observed_price: 50 + idx,
        stock_on_hand: 10,
      }));
      const res = sanitizeItemsForIngest(rows, { maxItems: 2 });

      expect(res.items).toHaveLength(2);
      expect(res.truncatedCount).toBe(3);
      expect(res.droppedEmptyRows).toBe(0);
      expect(res.items.map((i) => i.external_sku_id)).toEqual(['SKU-101', 'SKU-102']);
    } finally {
      cleanup();
    }
  });
});

describe('sanitizeItemsForIngest - truncamento e descarte', () => {
  it('aplica maxItems após descartar linhas vazias e reporta truncatedCount', async () => {
    const { sanitizeItemsForIngest, cleanup } = await loadSanitizeItemsForIngest();
    try {
      const rows = [
        { external_sku_id: 'ROW-1', product_title: 'Produto 1', observed_price: 0 },
        { external_sku_id: 'SKU-A', product_title: 'Item A', observed_price: 50, stock_on_hand: 10 },
        { external_sku_id: 'SKU-B', product_title: 'Item B', observed_price: 60, stock_on_hand: 12 },
        { external_sku_id: 'SKU-C', product_title: 'Item C', observed_price: 70, stock_on_hand: 8 },
        { external_sku_id: 'SKU-D', product_title: 'Item D', observed_price: 80, stock_on_hand: 5 },
      ];

      const res = sanitizeItemsForIngest(rows, { maxItems: 2 });

      expect(res.droppedEmptyRows).toBe(1);
      expect(res.items.map((i) => i.external_sku_id)).toEqual(['SKU-A', 'SKU-B']);
      expect(res.truncatedCount).toBe(2);
      expect(res.quarantinedCount).toBe(0);
    } finally {
      cleanup();
    }
  });
});
