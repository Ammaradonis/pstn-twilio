import { type MiddlewareConsumer, Module, type NestModule } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { ThrottlerModule } from '@nestjs/throttler';

import { PrismaModule } from './prisma/prisma.module';
import { RedisModule } from './redis/redis.module';
import { SignalwireHttpLogger, SignalwireThrottlerGuard } from './signalwire/signalwire-http';
import { SignalwireModule } from './signalwire/signalwire.module';

/**
 * Root module of the SignalWire API process (`signalwire-main.ts`).
 *
 * This is a separate Nest application from the Twilio API (`main.ts` → `AppModule`). It
 * shares only infrastructure clients — Postgres through PrismaModule, Redis through
 * RedisModule — and the JWT verification contract. It does not load any Twilio, BulkVS,
 * auth-issuing, voice, webhook, recording or realtime module of the existing API.
 *
 * Unlike AppModule, the throttler here is actually enforced (APP_GUARD).
 */
@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    ThrottlerModule.forRoot([{ name: 'short', ttl: 60_000, limit: 120 }]),
    PrismaModule,
    RedisModule,
    SignalwireModule,
  ],
  providers: [{ provide: APP_GUARD, useClass: SignalwireThrottlerGuard }],
})
export class SignalwireAppModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(SignalwireHttpLogger).forRoutes('*');
  }
}
