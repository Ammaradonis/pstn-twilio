import { MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { ThrottlerModule } from '@nestjs/throttler';

import { AiCallsModule } from './ai-calls/ai-calls.module';
import { AuditModule } from './audit/audit.module';
import { AuditLogsModule } from './audit-logs/audit-logs.module';
import { AuthModule } from './auth/auth.module';
import { CallsModule } from './calls/calls.module';
import { HttpLoggerMiddleware } from './common/http-logger.middleware';
import { RequestIdMiddleware } from './common/request-id.middleware';
import { CostsModule } from './costs/costs.module';
import { DiagnosticsModule } from './diagnostics/diagnostics.module';
import { HealthModule } from './health/health.module';
import { JobsModule } from './jobs/jobs.module';
import { MessagesModule } from './messages/messages.module';
import { NumbersModule } from './numbers/numbers.module';
import { PrismaModule } from './prisma/prisma.module';
// The two carrier softphones on the existing FreeSWITCH platform (/voipms/* and
// /telnyx/*). Additive: they import the shared PstnModule and SoftphoneModule and
// never touch TwilioModule, SignalWire or the BulkVS gateway.
import { PstnModule } from './providers/pstn.module';
import { TelnyxModule } from './providers/telnyx/telnyx.module';
import { VoipmsModule } from './providers/voipms/voipms.module';
import { RealtimeModule } from './realtime/realtime.module';
import { RecordingsModule } from './recordings/recordings.module';
import { RedisModule } from './redis/redis.module';
import { SheetsModule } from './sheets/sheets.module';
import { SmsCampaignModule } from './sms-campaign/sms-campaign.module';
// The independent FreeSWITCH + BulkVS platform (/softphone/*). Additive: it shares
// Prisma, Redis, Audit, Recordings and Realtime, and never imports TwilioModule.
import { SoftphoneModule } from './softphone/softphone.module';
import { TwilioModule } from './twilio/twilio.module';
import { VoiceModule } from './voice/voice.module';
import { VoiceAppModule } from './voice-app/voice-app.module';
import { VoicemailDropModule } from './voicemail-drop/voicemail-drop.module';
import { WebhooksModule } from './webhooks/webhooks.module';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    ThrottlerModule.forRoot([
      { ttl: 60000, limit: 10, name: 'short' },
      { ttl: 900000, limit: 100, name: 'medium' },
    ]),
    PrismaModule,
    AuditModule,
    AuthModule,
    HealthModule,
    RedisModule,
    TwilioModule,
    RealtimeModule,
    RecordingsModule,
    NumbersModule,
    MessagesModule,
    VoiceModule,
    CallsModule,
    WebhooksModule,
    DiagnosticsModule,
    AuditLogsModule,
    AiCallsModule,
    SheetsModule,
    VoiceAppModule,
    VoicemailDropModule,
    SmsCampaignModule,
    SoftphoneModule,
    PstnModule,
    VoipmsModule,
    TelnyxModule,
    CostsModule,
    JobsModule,
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(RequestIdMiddleware, HttpLoggerMiddleware).forRoutes('*');
  }
}
