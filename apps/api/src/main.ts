import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module.js';
import type { NestExpressApplication } from '@nestjs/platform-express';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule);
  app.setGlobalPrefix('api');
  // owner review 5901466828 P0-3: honour the PM2/ecosystem environment names
  // (IDEPOT_API_PORT first, PORT as the Node-convention fallback) and bind
  // loopback by default — a public bind must be an explicit decision
  // (IDEPOT_API_HOST), never an accident of staging.
  const port = Number(process.env.IDEPOT_API_PORT ?? process.env.PORT ?? 3001);
  const host = process.env.IDEPOT_API_HOST ?? '127.0.0.1';
  await app.listen(port, host);
  process.stdout.write(`idepot api listening on ${host}:${port} (prefix /api)\n`);
}

void bootstrap();
