import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';
import {
  buildChromeExtensionZip,
  buildChromeExtensionZipBlob,
  EXTENSION_BUILD_VERSION,
} from '../src/server/extensionPackager.ts';

describe('extensionPackager MV3 v0.5.0', () => {
  it('packages aligned host_permissions, modular MV3 files, valid JS syntax, and no hardcoded tokens', async () => {
    const apiBaseUrl = 'https://ais-dev-o37gccq3a5twwkzjn7lrdp-625208092156.us-west1.run.app';
    const buf = await buildChromeExtensionZip({
      apiBaseUrl,
      tenantId: 'tnt_demo',
      shopId: 'shop_br_principal',
      currency: 'BRL',
      timezone: 'America/Sao_Paulo',
    });
    const blob = await buildChromeExtensionZipBlob({
      apiBaseUrl,
      tenantId: 'tnt_demo',
      shopId: 'shop_br_principal',
      currency: 'BRL',
      timezone: 'America/Sao_Paulo',
    });
    expect(buf.length).toBeGreaterThan(2000);
    expect(blob.size).toBe(buf.length);

    const zip = await JSZip.loadAsync(buf);
    const expectedFiles = [
      'manifest.json',
      'cryptoAndQueue.js',
      'columnMapper.js',
      'sellerDomExtractor.js',
      'sellerTableParser.js',
      'popupPreview.js',
      'filterAndFlagBatch.js',
      'chunkedSubmit.js',
      'badgeSync.js',
      'serviceWorker.js',
      'sellerCollector.js',
      'popup.html',
      'popup.js',
      'README.txt',
    ];
    for (const file of expectedFiles) {
      expect(zip.file(file)).not.toBeNull();
    }

    const popupHtml = await zip.file('popup.html')!.async('string');
    expect(popupHtml).toContain('id="previewBtn"');
    expect(popupHtml).toContain('id="previewBox"');
    expect(popupHtml).toContain('id="previewList"');
    expect(popupHtml).toContain('id="clearQueueBtn"');
    expect(popupHtml).toContain('id="csvFallbackBox"');
    expect(popupHtml).toContain('id="openCsvFallbackBtn"');
    expect(popupHtml).toMatch(/id="captureBtn"[^>]*disabled/);
    const previewContent = await zip.file('popupPreview.js')!.async('string');
    expect(previewContent).toContain('scripting_blocked_use_csv');

    const manifest = JSON.parse(await zip.file('manifest.json')!.async('string')) as {
      manifest_version: number;
      version: string;
      permissions: string[];
      host_permissions: string[];
      background: { service_worker: string; type: string };
    };
    expect(manifest.manifest_version).toBe(3);
    expect(manifest.version).toBe(EXTENSION_BUILD_VERSION);
    expect(manifest.permissions).toEqual(['storage', 'alarms', 'activeTab', 'scripting']);
    expect(manifest.host_permissions).toContain(`${apiBaseUrl}/*`);
    expect(manifest.host_permissions).toContain('https://seller-br.tiktok.com/*');
    expect(manifest.host_permissions).toContain('https://seller.tiktokglobalshop.com/*');
    expect(manifest.host_permissions).toContain('https://seller-us.tiktok.com/*');
    expect(manifest.background).toEqual({ service_worker: 'serviceWorker.js', type: 'module' });

    // Validate JS syntax for every generated script via Node --check
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ext-mv3-test-'));
    try {
      for (const file of [
        'cryptoAndQueue.js',
        'columnMapper.js',
        'sellerDomExtractor.js',
        'sellerTableParser.js',
        'popupPreview.js',
        'filterAndFlagBatch.js',
        'chunkedSubmit.js',
        'badgeSync.js',
        'serviceWorker.js',
        'sellerCollector.js',
        'popup.js',
      ]) {
        const content = await zip.file(file)!.async('string');
        expect(content).not.toContain('innerHTML');
        expect(content).not.toMatch(/tts_ext_[a-zA-Z0-9]{16,}/);
        const outPath = path.join(tmpDir, file);
        fs.writeFileSync(outPath, content, 'utf8');
        execFileSync(process.execPath, ['--check', '--input-type=module'], {
          input: content,
        });
        expect(fs.existsSync(outPath)).toBe(true);
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('rejects non-HTTPS remote origins when aligning manifest host_permissions', async () => {
    const buf = await buildChromeExtensionZip({
      apiBaseUrl: 'javascript:alert(1)',
      tenantId: 'tnt_demo',
      shopId: 'shop_br',
      currency: 'BRL',
      timezone: 'America/Sao_Paulo',
    });
    const zip = await JSZip.loadAsync(buf);
    const manifest = JSON.parse(await zip.file('manifest.json')!.async('string')) as {
      host_permissions: string[];
    };
    expect(manifest.host_permissions.some((h) => h.startsWith('javascript:'))).toBe(false);
    expect(manifest.host_permissions.some((h) => h.startsWith('https://'))).toBe(true);
  });

  it('flags missing_sku, missing_title, and missing_price in popupPreview.js flagPreviewRows', async () => {
    const buf = await buildChromeExtensionZip({
      apiBaseUrl: 'https://ais-dev-csp2ces6gju4fdbhojbhfp-467273287057.us-west1.run.app',
      tenantId: 'tnt_demo',
      shopId: 'shop_br',
      currency: 'BRL',
      timezone: 'America/Sao_Paulo',
    });
    const zip = await JSZip.loadAsync(buf);
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ext-preview-test-'));
    try {
      fs.writeFileSync(
        path.join(tmpDir, 'columnMapper.js'),
        await zip.file('columnMapper.js')!.async('string'),
        'utf8',
      );
      fs.writeFileSync(
        path.join(tmpDir, 'sellerTableParser.js'),
        await zip.file('sellerTableParser.js')!.async('string'),
        'utf8',
      );
      const previewPath = path.join(tmpDir, 'popupPreview.js');
      fs.writeFileSync(previewPath, await zip.file('popupPreview.js')!.async('string'), 'utf8');
      const { flagPreviewRows } = (await import(previewPath)) as {
        flagPreviewRows: (
          rows: Array<{ external_sku_id: string; product_title: string; observed_price: number }>,
        ) => Array<{
          external_sku_id: string;
          product_title: string;
          observed_price: number;
          issues: string[];
        }>;
      };

      const flagged = flagPreviewRows([
        { external_sku_id: 'SKU-OK-1', product_title: 'Camiseta Tech', observed_price: 89.9 },
        { external_sku_id: 'ROW-2', product_title: 'Produto 2', observed_price: 0 },
        { external_sku_id: '', product_title: 'Tênis Runner', observed_price: -5 },
      ]);

      expect(flagged[0].issues).toEqual([]);
      expect(flagged[1].issues).toEqual(['missing_sku', 'missing_title', 'missing_price']);
      expect(flagged[2].external_sku_id).toBe('ROW-3');
      expect(flagged[2].observed_price).toBe(0);
      expect(flagged[2].issues).toEqual(['missing_sku', 'missing_price']);

      const popupHtml = await zip.file('popup.html')!.async('string');
      expect(popupHtml).toContain('id="previewWarning"');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('drops empty placeholder rows and populates field_flags.missing_fields in filterAndFlagBatch.js', async () => {
    const buf = await buildChromeExtensionZip({
      apiBaseUrl: 'https://ais-dev-csp2ces6gju4fdbhojbhfp-467273287057.us-west1.run.app',
      tenantId: 'tnt_demo',
      shopId: 'shop_br',
      currency: 'BRL',
      timezone: 'America/Sao_Paulo',
    });
    const zip = await JSZip.loadAsync(buf);
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ext-filter-test-'));
    try {
      const filterPath = path.join(tmpDir, 'filterAndFlagBatch.js');
      fs.writeFileSync(
        filterPath,
        await zip.file('filterAndFlagBatch.js')!.async('string'),
        'utf8',
      );
      const { sanitizeItemsForIngest } = (await import(filterPath)) as {
        sanitizeItemsForIngest: (rows: Array<Record<string, unknown>>) => {
          items: Array<{
            external_sku_id: string;
            product_title: string;
            observed_price: number;
            field_flags: { missing_fields: string[]; estimated_fields: string[] };
          }>;
          droppedEmptyRows: number;
          quarantinedCount: number;
        };
      };

      const emptyOnly = sanitizeItemsForIngest([
        { external_sku_id: 'ROW-1', product_title: 'Produto 1', observed_price: 0 },
      ]);
      expect(emptyOnly.items).toHaveLength(0);
      expect(emptyOnly.droppedEmptyRows).toBe(1);
      expect(emptyOnly.quarantinedCount).toBe(0);

      const mixed = sanitizeItemsForIngest([
        { external_sku_id: 'ROW-1', product_title: 'Produto 1', observed_price: 0 },
        {
          external_sku_id: 'SKU-10',
          product_title: 'Jaqueta Corta Vento',
          observed_price: 129.9,
          stock_on_hand: 15,
        },
        {
          external_sku_id: 'SKU-11',
          product_title: 'Produto 3',
          observed_price: 0,
        },
      ]);
      expect(mixed.droppedEmptyRows).toBe(1);
      expect(mixed.quarantinedCount).toBe(1);
      expect(mixed.items).toHaveLength(2);
      expect(mixed.items[0].field_flags.missing_fields).toEqual([]);
      expect(mixed.items[1].field_flags.missing_fields).toEqual([
        'product_title',
        'observed_price',
        'stock_on_hand',
      ]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
