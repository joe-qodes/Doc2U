import type { NestExpressApplication } from '@nestjs/platform-express';
import { WsAdapter } from '@nestjs/platform-ws';
import type { NextFunction, Request, Response } from 'express';
import { SYNC_LIMITS } from '@doc2u/contracts';
import { ApiExceptionFilter } from './common/http-exception.filter';

/** Shared by main.ts and the API tests, so tests exercise the real pipeline. */
export function configureApp(app: NestExpressApplication): void {
  app.setGlobalPrefix('api/v1');
  app.useWebSocketAdapter(new WsAdapter(app));
  app.useGlobalFilters(new ApiExceptionFilter());
  // Browsers and Android would otherwise keep patient data in a readable cache, which sign out
  // does not remove (TM-06).
  app.use((_req: Request, res: Response, next: NextFunction) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });
  app.useBodyParser('json', {
    limit: SYNC_LIMITS.maxBatchBytes,
    // LiveKit signs its webhooks over the raw body and sends them with its own content type.
    type: ['application/json', 'application/webhook+json'],
  });
}
