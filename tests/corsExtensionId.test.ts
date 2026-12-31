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

describe('CORS restrito por CHROME_EXTENSION_ID (Express)', () => {
  const prevAllowExt = process.env.ALLOW_EXTENSION_ORIGIN;
  const prevExtId = process.env.CHROME_EXTENSION_ID;
  const prevAllowedOrigins = process.env.ALLOWED_ORIGINS;

  afterEach(() => {
    for (const [key, prev] of [
      ['ALLOW_EXTENSION_ORIGIN', prevAllowExt],
      ['CHROME_EXTENSION_ID', prevExtId],
      ['ALLOWED_ORIGINS', prevAllowedOrigins],
    ] as const) {
      if (prev === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = prev;
      }
    }
  });

  it('aceita o ID configurado e bloqueia um chrome-extension:// diferente mesmo com ALLOW_EXTENSION_ORIGIN=true', async () => {
    const allowedId = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const foreignId = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

    process.env.ALLOW_EXTENSION_ORIGIN = 'true';
    process.env.CHROME_EXTENSION_ID = allowedId;
    process.env.ALLOWED_ORIGINS =
      'https://ais-dev-csp2ces6gju4fdbhojbhfp-467273287057.us-west1.run.app';

    const allowedRes = await sendPreflight(`chrome-extension://${allowedId}`);
    expect(allowedRes.status).toBe(204);
    expect(allowedRes.headers.get('access-control-allow-origin')).toBe(
      `chrome-extension://${allowedId}`,
    );

    const blockedRes = await sendPreflight(`chrome-extension://${foreignId}`);
    expect(blockedRes.status).toBeGreaterThanOrEqual(400);
    expect(blockedRes.status).toBe(403);
    expect(blockedRes.headers.get('access-control-allow-origin')).toBeNull();
    expect(await blockedRes.json()).toEqual({ error: 'extension_id_not_allowed' });
  });
});
