import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';
import { buildChromeExtensionZip } from '../src/server/extensionPackager.ts';

function installChromeStorageMock() {
  const state: Record<string, unknown> = {};
  (globalThis as Record<string, unknown>).chrome = {
    storage: {
      local: {
        get: async (keys: string[]) => {
          const out: Record<string, unknown> = {};
          for (const k of keys) {
            if (k in state) out[k] = state[k];
          }
          return out;
        },
        set: async (patch: Record<string, unknown>) => {
          Object.assign(state, patch);
        },
      },
    },
  };
  return state;
}

describe('Gate 3: fila offline e assinatura X-Content-SHA256 em cryptoAndQueue.js', () => {
  it('deduplica lotes por Idempotency-Key, limita a 100 itens, limpa fila e classifica status HTTP', async () => {
    installChromeStorageMock();
    const buf = await buildChromeExtensionZip({
      apiBaseUrl: 'https://validado.croca.shop',
      tenantId: 'tnt_demo',
      shopId: 'shop_br',
      currency: 'BRL',
      timezone: 'America/Sao_Paulo',
    });
    const zip = await JSZip.loadAsync(buf);
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ext-queue-test-'));
    try {
      const modPath = path.join(tmpDir, 'cryptoAndQueue.js');
      fs.writeFileSync(modPath, await zip.file('cryptoAndQueue.js')!.async('string'), 'utf8');

      const mod = (await import(modPath)) as {
        sha256Hex: (input: string) => Promise<string>;
        enqueueBatch: (b: { idempotencyKey: string; payload: string }) => Promise<unknown[]>;
        getQueue: () => Promise<Array<{ idempotencyKey: string }>>;
        removeFromQueue: (key: string) => Promise<void>;
        clearQueue: () => Promise<void>;
        classifyHttpStatus: (status: number) => string;
        normalizeBaseUrl: (url: string) => string;
      };

      const sample = JSON.stringify({ sku: 'SKU-TWS-01', price: 129.9 });
      expect(await mod.sha256Hex(sample)).toBe(
        crypto.createHash('sha256').update(sample, 'utf8').digest('hex'),
      );

      expect(mod.normalizeBaseUrl('https://validado.croca.shop///')).toBe(
        'https://validado.croca.shop',
      );
      expect(() => mod.normalizeBaseUrl('http://evil.example.com')).toThrow();

      await mod.enqueueBatch({ idempotencyKey: 'idem-001', payload: sample });
      await mod.enqueueBatch({ idempotencyKey: 'idem-001', payload: sample }); // deduplicated
      expect(await mod.getQueue()).toHaveLength(1);

      for (let i = 2; i <= 105; i++) {
        await mod.enqueueBatch({ idempotencyKey: `idem-${i}`, payload: sample });
      }
      const capped = await mod.getQueue();
      expect(capped).toHaveLength(100);
      expect(capped[capped.length - 1].idempotencyKey).toBe('idem-105');

      await mod.removeFromQueue('idem-105');
      expect((await mod.getQueue()).some((q) => q.idempotencyKey === 'idem-105')).toBe(false);

      await mod.clearQueue();
      expect(await mod.getQueue()).toHaveLength(0);

      expect(mod.classifyHttpStatus(202)).toBe('accepted');
      expect(mod.classifyHttpStatus(200)).toBe('accepted');
      expect(mod.classifyHttpStatus(409)).toBe('conflict_stop');
      expect(mod.classifyHttpStatus(401)).toBe('auth_stop');
      expect(mod.classifyHttpStatus(403)).toBe('auth_stop');
      expect(mod.classifyHttpStatus(422)).toBe('drop_invalid');
      expect(mod.classifyHttpStatus(400)).toBe('drop_invalid');
      expect(mod.classifyHttpStatus(426)).toBe('drop_invalid');
      expect(mod.classifyHttpStatus(429)).toBe('retry_queue');
      expect(mod.classifyHttpStatus(500)).toBe('retry_queue');
      expect(mod.classifyHttpStatus(0)).toBe('retry_queue');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      delete (globalThis as Record<string, unknown>).chrome;
    }
  });
});
