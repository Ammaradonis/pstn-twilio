import { Global, Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';

import { RealtimeGateway } from './realtime.gateway';
import { RealtimeService } from './realtime.service';

@Global()
@Module({
  imports: [
    JwtModule.registerAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        secret: config.getOrThrow('JWT_SECRET'),
      }),
    }),
  ],
  providers: [RealtimeGateway, RealtimeService],
  // RealtimeGateway is exported so the softphone module can emit its own
  // `softphone.*` events to a user's existing room. It adds no new connection,
  // namespace or listener; the Twilio events keep using RealtimeService.
  exports: [RealtimeService, RealtimeGateway],
})
export class RealtimeModule {}
