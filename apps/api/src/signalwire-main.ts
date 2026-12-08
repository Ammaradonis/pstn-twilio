import { Logger, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import helmet from 'helmet';

import { SignalwireAppModule } from './signalwire-app.module';

/**
 * Entry point of the SignalWire API — a separate process and a separate deployment
 * (Fly app `pstn-signalwire-api`, see deploy/signalwire/). The Twilio API's entry point
 * (`main.ts`) is not imported, changed or extended by this file.
 */

const FIXED_ORIGINS = [
  'https://bestsoftphone.site',
  'https://www.bestsoftphone.site',
  'https://app.bestsoftphone.site',
  'https://pstn-twilio-web.pages.dev',
  'http://localhost:5173',
  'http://127.0.0.1:5173',
];

function origins(config: ConfigService): string[] {
  const extra = (config.get<string>('SIGNALWIRE_CORS_ORIGINS') ?? '')
    .split(',')
    .map((o) => o.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  return Array.from(new Set([...FIXED_ORIGINS, ...extra]));
}

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create<NestExpressApplication>(SignalwireAppModule, {
    logger: ['error', 'warn', 'log'],
    bodyParser: false,
  });
  // mod_json_cdr records are tens of KB; nothing else here is large.
  app.useBodyParser('json', { limit: '1mb' });
  // mod_xml_curl posts form bodies with every channel variable.
  app.useBodyParser('urlencoded', { limit: '512kb', extended: false });
  app.set('trust proxy', true);
  const config = app.get(ConfigService);
  const logger = new Logger('SignalwireBootstrap');

  app.use(helmet());
  const allowed = origins(config);
  app.enableCors({
    origin: (origin, callback) =>
      callback(null, !origin || allowed.includes(origin.replace(/\/+$/, ''))),
    credentials: false,
  });
  app.useGlobalPipes(
    new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
  );
  app.setGlobalPrefix('api');
  app.enableShutdownHooks();

  const port = Number(config.get('SIGNALWIRE_PORT') ?? config.get('PORT') ?? 3100);
  await app.listen(port, '0.0.0.0');
  logger.log(
    `SignalWire API listening on :${port}/api/signalwire (platform ${config.get('SIGNALWIRE_PLATFORM_ENABLED') === 'true' ? 'ENABLED' : 'inert'})`,
  );
}

bootstrap().catch((error) => {
  console.error(
    'Failed to bootstrap the SignalWire API:',
    error instanceof Error ? error.message : error,
  );
  process.exit(1);
});
