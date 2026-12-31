import type { IncomingMessage, ServerResponse } from 'node:http';
import { createApiApp } from '../server.ts';

type ExpressHandler = (req: IncomingMessage, res: ServerResponse) => void;

let cachedHandler: ExpressHandler | null = null;

export default function handler(req: IncomingMessage, res: ServerResponse) {
  if (!cachedHandler) {
    try {
      cachedHandler = createApiApp() as unknown as ExpressHandler;
    } catch (err) {
      const code = err instanceof Error ? err.message : 'server_init_failed';
      console.error('Vercel api/index initialization failed:', err);
      res.statusCode = 500;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(
        JSON.stringify({
          error: 'server_init_failed',
          detail: code,
        }),
      );
      return;
    }
  }
  return cachedHandler(req, res);
}
