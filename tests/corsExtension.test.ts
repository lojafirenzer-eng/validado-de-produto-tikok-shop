import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { createApiApp } from '../server.ts';

async function sendPreflight(origin: string, urlPath = '/v1/ingest/tiktok-shop/daily-metrics') {
  const app = createApiApp();
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const addr = server.address();
    if (!addr || typeof addr === 'string') {
      throw new Error('Unexpected server address');
    }
    return await fetch(`http://127.0.0.1:${addr.port}${urlPath}`, {
      method: 'OPTIONS',
      headers: {
        Origin: origin,
        'Access-Control-Request-Method': 'POST',
      },
    });
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
  }
}

describe('CORS e allowlist estrita por CHROME_EXTENSION_ID (Express)', () => {
  const prevAllowExt = process.env.ALLOW_EXTENSION_ORIGIN;
  const prevAllowedOrigins = process.env.ALLOWED_ORIGINS;
  const prevChromeExtId = process.env.CHROME_EXTENSION_ID;
  const prevNodeEnv = process.env.NODE_ENV;

  afterEach(() => {
    for (const [key, prev] of [
      ['ALLOW_EXTENSION_ORIGIN', prevAllowExt],
      ['ALLOWED_ORIGINS', prevAllowedOrigins],
      ['CHROME_EXTENSION_ID', prevChromeExtId],
      ['NODE_ENV', prevNodeEnv],
    ] as const) {
      if (prev === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = prev;
      }
    }
  });

  const allowedExtId = 'abcdefabcdefabcdefabcdefabcdefab';
  const secondExtId = 'ponmlkjihgfedcbaponmlkjihgfedcba';
  const otherExtId = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const panelOrigin = 'https://ais-dev-csp2ces6gju4fdbhojbhfp-467273287057.us-west1.run.app';

  it('aceita apenas chrome-extension://<id> listado em CHROME_EXTENSION_ID', async () => {
    process.env.CHROME_EXTENSION_ID = `${allowedExtId}, ${secondExtId}`;
    process.env.ALLOW_EXTENSION_ORIGIN = 'false';
    process.env.ALLOWED_ORIGINS = panelOrigin;

    const ok1 = await sendPreflight(`chrome-extension://${allowedExtId}`);
    expect(ok1.status).toBe(204);
    expect(ok1.headers.get('access-control-allow-origin')).toBe(
      `chrome-extension://${allowedExtId}`,
    );

    const ok2 = await sendPreflight(`chrome-extension://${secondExtId}`);
    expect(ok2.status).toBe(204);
    expect(ok2.headers.get('access-control-allow-origin')).toBe(
      `chrome-extension://${secondExtId}`,
    );

    const blocked = await sendPreflight(`chrome-extension://${otherExtId}`);
    expect(blocked.status).toBe(403);
    expect(blocked.headers.get('access-control-allow-origin')).toBeNull();
    expect(await blocked.json()).toEqual({ error: 'extension_id_not_allowed' });
  });

  it('bloqueia outro ID mesmo quando ALLOW_EXTENSION_ORIGIN=true se CHROME_EXTENSION_ID estiver definido', async () => {
    process.env.CHROME_EXTENSION_ID = allowedExtId;
    process.env.ALLOW_EXTENSION_ORIGIN = 'true';
    process.env.ALLOWED_ORIGINS = panelOrigin;

    const blocked = await sendPreflight(`chrome-extension://${otherExtId}`);
    expect(blocked.status).toBe(403);
    expect(blocked.headers.get('access-control-allow-origin')).toBeNull();
    expect(await blocked.json()).toEqual({ error: 'extension_id_not_allowed' });
  });

  it('falha no startup em produção quando ALLOW_EXTENSION_ORIGIN=true sem CHROME_EXTENSION_ID', () => {
    delete process.env.CHROME_EXTENSION_ID;
    process.env.ALLOW_EXTENSION_ORIGIN = 'true';
    process.env.NODE_ENV = 'production';
    process.env.ALLOWED_ORIGINS = panelOrigin;

    expect(() => createApiApp()).toThrow('missing_chrome_extension_id_in_production');
  });

  it('permite chrome-extension:// válido apenas em dev quando ALLOW_EXTENSION_ORIGIN=true e sem CHROME_EXTENSION_ID', async () => {
    delete process.env.CHROME_EXTENSION_ID;
    process.env.ALLOW_EXTENSION_ORIGIN = 'true';
    process.env.NODE_ENV = 'development';
    process.env.ALLOWED_ORIGINS = panelOrigin;

    const ok = await sendPreflight(`chrome-extension://${allowedExtId}`);
    expect(ok.status).toBe(204);
    expect(ok.headers.get('access-control-allow-origin')).toBe(
      `chrome-extension://${allowedExtId}`,
    );

    const malformed = await sendPreflight('chrome-extension://id-invalido');
    expect(malformed.status).toBe(403);
    expect(malformed.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('bloqueia origem externa não listada', async () => {
    process.env.CHROME_EXTENSION_ID = allowedExtId;
    process.env.ALLOW_EXTENSION_ORIGIN = 'false';
    process.env.ALLOWED_ORIGINS = panelOrigin;

    const res = await sendPreflight('https://evil.example.com');
    expect(res.status).toBe(403);
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
    expect(await res.json()).toEqual({ error: 'origin_not_allowed' });
  });

  it('aceita origem explícita listada em ALLOWED_ORIGINS', async () => {
    process.env.CHROME_EXTENSION_ID = allowedExtId;
    process.env.ALLOW_EXTENSION_ORIGIN = 'false';
    process.env.ALLOWED_ORIGINS = panelOrigin;

    const res = await sendPreflight(panelOrigin);
    expect(res.status).toBe(204);
    expect(res.headers.get('access-control-allow-origin')).toBe(panelOrigin);
  });
});
