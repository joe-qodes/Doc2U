import 'reflect-metadata';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { WsAdapter } from '@nestjs/platform-ws';
import { AppModule } from './app.module';
import { ApiExceptionFilter } from './common/http-exception.filter';
import { applyLimits } from './platform/rate-limit';

for (const candidate of [resolve(process.cwd(), '.env'), resolve(process.cwd(), '../../.env')]) {
  if (existsSync(candidate) && typeof process.loadEnvFile === 'function') {
    process.loadEnvFile(candidate);
    break;
  }
}

async function bootstrap() {
  // rawBody: true is required for LiveKit webhook signature verification (Build Plan p. 12).
  // LiveKit sends webhooks with Content-Type: application/webhook+json, so we register
  // the JSON body parser for both standard JSON and LiveKit's webhook media type.
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    bodyParser: false,
    rawBody: true,
  });
  applyLimits(app);
  app.useBodyParser('json', {
    limit: '256kb',
    type: ['application/json', 'application/webhook+json'],
  });
  app.useBodyParser('urlencoded', { limit: '256kb', extended: true });

  app.setGlobalPrefix('api/v1');
  app.useWebSocketAdapter(new WsAdapter(app));
  app.useGlobalFilters(new ApiExceptionFilter());

  app.enableCors({
    origin: process.env.CORS_ORIGIN?.split(',') ?? true,
    credentials: true,
  });

  const port = Number(process.env.PORT ?? 3000);
  await app.listen(port, '0.0.0.0');
  Logger.log(`Doc2U API listening on http://0.0.0.0:${port}/api/v1 (WS at /ws)`, 'Bootstrap');
}

void bootstrap();
