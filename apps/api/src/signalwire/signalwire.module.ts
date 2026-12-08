import { Module } from '@nestjs/common';

import { SignalwireAdminService } from './signalwire-admin.service';
import { SignalwireAuditService } from './signalwire-audit.service';
import { SignalwireCallsService } from './signalwire-calls.service';
import { SignalwireDevicesService } from './signalwire-devices.service';
import {
  SignalwireOwnerGuard,
  SignalwireSwitchGuard,
  SignalwireUserGuard,
} from './signalwire-guards';
import { SignalwireIdentityService } from './signalwire-identity.service';
import { SignalwireIntentsService } from './signalwire-intents.service';
import { SignalwireMaintenanceService } from './signalwire-maintenance.service';
import { SignalwirePortalService } from './signalwire-portal.service';
import { SignalwireRealtime } from './signalwire-realtime';
import { SignalwireRealtimeGateway } from './signalwire-realtime.gateway';
import { SignalwireRestClient } from './signalwire-rest.client';
import { SignalwireStatusService } from './signalwire-status.service';
import { SignalwireSwitchController } from './signalwire-switch.controller';
import { SignalwireConfig } from './signalwire.config';
import {
  SignalwireAdminController,
  SignalwireController,
  SignalwireHealthController,
} from './signalwire.controller';

/**
 * The SignalWire platform. Imported ONLY by `SignalwireAppModule` (signalwire-app.module.ts),
 * which only `signalwire-main.ts` boots. The Twilio `AppModule` never imports it, and
 * `signalwire-preservation.test.ts` fails the build if that changes.
 *
 * Depends on the global PrismaModule / RedisModule / ConfigModule the app module provides,
 * and on nothing else from the existing API: no AuthModule, TwilioModule, VoiceModule,
 * RealtimeModule, RecordingsModule, AuditModule or SoftphoneModule.
 */
@Module({
  controllers: [
    SignalwireHealthController,
    SignalwireController,
    SignalwireAdminController,
    SignalwireSwitchController,
  ],
  providers: [
    SignalwireConfig,
    SignalwireIdentityService,
    SignalwireAuditService,
    SignalwireRealtime,
    SignalwireRealtimeGateway,
    SignalwireStatusService,
    SignalwireDevicesService,
    SignalwireCallsService,
    SignalwireIntentsService,
    SignalwireRestClient,
    SignalwirePortalService,
    SignalwireAdminService,
    SignalwireMaintenanceService,
    SignalwireUserGuard,
    SignalwireOwnerGuard,
    SignalwireSwitchGuard,
  ],
  exports: [SignalwireConfig],
})
export class SignalwireModule {}
