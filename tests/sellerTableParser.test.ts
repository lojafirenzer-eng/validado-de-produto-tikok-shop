import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';
import { buildChromeExtensionZip } from '../src/server/extensionPackager.ts';

interface ColumnMapping {
  skuCol: number;
  titleCol: number;
  priceCol: number;
  ordersCol: number;
  unitsCol: number;
  revenueCol: number;
  stockCol: number;
}

interface ParsedSellerRow {
  external_sku_id: string;
  product_title: string;
  observed_price: number;
  orders_count: number;
  units_sold: number;
  gross_revenue: number;
  stock_on_hand: number | null;
  issues: string[];
}

const mapping: ColumnMapping = {
  skuCol: 1,
  titleCol: 0,
  priceCol: 2,
  ordersCol: 3,
  unitsCol: 4,
  revenueCol: 5,
  stockCol: 6,
};

async function loadParserModules() {
  const buf = await buildChromeExtensionZip({
    apiBaseUrl: 'https://validado.croca.shop',
    tenantId: 'tnt_demo',
    shopId: 'shop_br',
    currency: 'BRL',
    timezone: 'America/Sao_Paulo',
  });
  const zip = await JSZip.loadAsync(buf);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'seller-parser-test-'));
  const parserPath = path.join(tmpDir, 'sellerTableParser.js');
  const extractorPath = path.join(tmpDir, 'sellerDomExtractor.js');
  fs.writeFileSync(
    parserPath,
    await zip.file('sellerTableParser.js')!.async('string'),
    'utf8',
  );
  fs.writeFileSync(
    extractorPath,
    await zip.file('sellerDomExtractor.js')!.async('string'),
    'utf8',
  );

  const parserMod = (await import(parserPath)) as {
    parseBrlNumber: (raw: string | undefined) => number | null;
    extractSellerTableRows: (
      rowsText: string[][],
      mapping: ColumnMapping,
      maxPriceBrl?: number,
    ) => ParsedSellerRow[];
  };
  const extractorMod = (await import(extractorPath)) as {
    extractRawSellerGridRows: (doc: unknown) => string[][];
  };

  return {
    ...parserMod,
    ...extractorMod,
    cleanup: () => fs.rmSync(tmpDir, { recursive: true, force: true }),
  };
}

describe('sellerTableParser e sellerDomExtractor', () => {
  it('converte valores monetários em BRL com vírgula e rejeita texto não numérico', async () => {
    const { parseBrlNumber, cleanup } = await loadParserModules();
    try {
      expect(parseBrlNumber('R$ 1.299,90')).toBe(1299.9);
      expect(parseBrlNumber('89,50')).toBe(89.5);
      expect(parseBrlNumber('24 SKUsExpandir')).toBeNull();
    } finally {
      cleanup();
    }
  });

  it('ignora linhas de agrupamento Expandir e sinaliza preços fora de faixa', async () => {
    const { extractSellerTableRows, cleanup } = await loadParserModules();
    try {
      const rows = [
        ['24 SKUsExpandir', '', 'R$ 0,00', '', '', '', ''],
        ['Produto 1', 'ROW-1', 'R$ 1.736.373.629.406.643.500,00', '0', '0', '0', '0'],
        ['Fone TWS Pro', 'SKU-TWS-01', 'R$ 129,90', '12', '14', 'R$ 1.818,60', '45'],
      ];

      const parsed = extractSellerTableRows(rows, mapping);

      expect(parsed).toHaveLength(2);
      expect(parsed[0].issues).toContain('price_out_of_range');
      expect(parsed[0].observed_price).toBe(0);
      expect(parsed[1]).toMatchObject({
        external_sku_id: 'SKU-TWS-01',
        product_title: 'Fone TWS Pro',
        observed_price: 129.9,
        orders_count: 12,
        units_sold: 14,
        stock_on_hand: 45,
        issues: [],
      });
    } finally {
      cleanup();
    }
  });

  it('extrai grade virtualizada role="grid" quando não há <table>', async () => {
    const { extractRawSellerGridRows, cleanup } = await loadParserModules();
    try {
      const fakeGridDoc = {
        querySelectorAll: (selector: string) => {
          if (selector === 'table tbody tr') return [];
          if (selector.includes('[role="grid"]')) {
            return [
              {
                querySelectorAll: (cellSel: string) => {
                  if (cellSel.includes('gridcell')) {
                    return [
                      { innerText: 'Fone TWS Pro' },
                      { innerText: 'SKU-TWS-01' },
                      { innerText: 'R$ 129,90' },
                    ];
                  }
                  return [];
                },
              },
            ];
          }
          return [];
        },
      };

      const rows = extractRawSellerGridRows(fakeGridDoc);
      expect(rows).toEqual([['Fone TWS Pro', 'SKU-TWS-01', 'R$ 129,90']]);
    } finally {
      cleanup();
    }
  });
});
