import 'reflect-metadata';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';
import { configureApp } from './configure-app';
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
  // Behind a host's proxy, use the caller's address so everyone does not share one rate limit.
  if (process.env.TRUST_PROXY) app.set('trust proxy', Number(process.env.TRUST_PROXY));
  applyLimits(app);
  app.useBodyParser('urlencoded', { limit: '256kb', extended: true });

  configureApp(app);

  app.enableCors({
    origin: process.env.CORS_ORIGIN?.split(',') ?? true,
    credentials: true,
  });

  const port = Number(process.env.PORT ?? 3000);
  await app.listen(port, '0.0.0.0');
  Logger.log(`Doc2U API listening on http://0.0.0.0:${port}/api/v1 (WS at /ws)`, 'Bootstrap');
}

void bootstrap();
