/* eslint-disable @typescript-eslint/no-explicit-any -- untyped SQL rows and driver internals */
// TM-08: flood limit (body size is limited in main.ts). In memory, so per API instance only.
import type { NestExpressApplication } from '@nestjs/platform-express';
import { randomUUID } from 'node:crypto';

export function applyLimits(app: NestExpressApplication) {
  // The browser tests run many devices from one address, so they raise this.
  const perMinute = Number(process.env.RATE_LIMIT_PER_MINUTE) || 300;
  const hits = new Map<string, number>();
  setInterval(() => hits.clear(), 60_000).unref();
  app.use((req: any, res: any, next: () => void) => {
    const login = req.path.endsWith('/auth/login');
    const key = `${login}:${req.ip}`;
    const n = (hits.get(key) ?? 0) + 1;
    hits.set(key, n);
    if (n > (login ? 10 : perMinute))
      return res
        .status(429)
        .json({ code: 'RATE_LIMITED', message: 'Try again in a minute', request_id: randomUUID() });
    next();
  });
  return () => hits.clear(); // lets tests start a fresh window
}
