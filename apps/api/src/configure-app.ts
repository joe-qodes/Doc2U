import type { NestExpressApplication } from '@nestjs/platform-express';
import { WsAdapter } from '@nestjs/platform-ws';
import { SYNC_LIMITS } from '@doc2u/contracts';
import { ApiExceptionFilter } from './common/http-exception.filter';

/** Shared by main.ts and the API tests, so tests exercise the real pipeline. */
export function configureApp(app: NestExpressApplication): void {
  app.setGlobalPrefix('api/v1');
  app.useWebSocketAdapter(new WsAdapter(app));
  app.useGlobalFilters(new ApiExceptionFilter());
  app.useBodyParser('json', {
    limit: SYNC_LIMITS.maxBatchBytes,
    // LiveKit signs its webhooks over the raw body and sends them with its own content type.
    type: ['application/json', 'application/webhook+json'],
  });
}
