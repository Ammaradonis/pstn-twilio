import { Module } from '@nestjs/common';

import { AuditModule } from '../audit/audit.module';
import { PrismaModule } from '../prisma/prisma.module';
import { RecordingsModule } from '../recordings/recordings.module';
import { RedisModule } from '../redis/redis.module';
import { TelephonyModule } from '../telephony/telephony.module';

import { SoftphoneAccessGuard } from './softphone-access.guard';
import { SoftphoneBridgeController } from './softphone-bridge.controller';
import { SoftphoneBridgeGuard } from './softphone-bridge.guard';
import { SoftphoneBridgeService } from './softphone-bridge.service';
import { SoftphoneCallsService } from './softphone-calls.service';
import { SoftphoneCdrService } from './softphone-cdr.service';
import { SoftphoneCredentialCrypto } from './softphone-credentials';
import { SoftphoneDevicesService } from './softphone-devices.service';
import { SoftphoneDiagnosticsService } from './softphone-diagnostics.service';
import { SoftphoneDialplanController } from './softphone-dialplan.controller';
import { SoftphoneDirectoryController } from './softphone-directory.controller';
import { SoftphoneDirectoryGuard } from './softphone-directory.guard';
import { SoftphoneIntentsService } from './softphone-intents.service';
import { SoftphoneMaintenanceService } from './softphone-maintenance.service';
import { SoftphoneNonceStore } from './softphone-nonce.store';
import { SoftphoneRecordingsService } from './softphone-recordings.service';
import { SoftphoneTurnService } from './softphone-turn.service';
import { SoftphoneConfig } from './softphone.config';
import { SoftphoneController } from './softphone.controller';

/**
 * The FreeSWITCH + BulkVS softphone platform.
 *
 * Everything in this module is inert unless `SOFTPHONE_ENABLED` is set: the services
 * return `not-configured` states, the controllers still mount but refuse, and no
 * background timer touches anything. That is what lets the existing CI job, which
 * boots the app with a stub environment, keep passing unchanged.
 *
 * It imports `TelephonyModule` for the provider adapters, and reuses the existing
 * Prisma, Redis, Audit, Recordings and Realtime infrastructure. It never imports
 * `TwilioModule`.
 */
@Module({
  imports: [PrismaModule, RedisModule, AuditModule, RecordingsModule, TelephonyModule],
  controllers: [
    SoftphoneController,
    SoftphoneBridgeController,
    SoftphoneDirectoryController,
    SoftphoneDialplanController,
  ],
  providers: [
    SoftphoneConfig,
    SoftphoneCredentialCrypto,
    SoftphoneTurnService,
    SoftphoneNonceStore,
    SoftphoneAccessGuard,
    SoftphoneBridgeGuard,
    SoftphoneDirectoryGuard,
    SoftphoneBridgeService,
    SoftphoneDevicesService,
    SoftphoneIntentsService,
    SoftphoneCallsService,
    SoftphoneCdrService,
    SoftphoneRecordingsService,
    SoftphoneDiagnosticsService,
    SoftphoneMaintenanceService,
  ],
  exports: [
    SoftphoneConfig,
    SoftphoneDiagnosticsService,
    SoftphoneDevicesService,
    SoftphoneCdrService,
    SoftphoneRecordingsService,
    // Exported for the VoIP.ms / Telnyx provider modules, which reuse this platform
    // rather than duplicating it: the intent authorizer (outbound), the call reader/
    // controller (hangup, hold, dtmf, claim, decline), the durable command queue
    // (health), and the mod_xml_curl guard the dialplan binding shares.
    //
    // Adding an export is additive: it widens what other modules may inject and
    // changes nothing about what this module does. Omitting these made `AppModule`
    // fail to resolve `PstnModule` at boot, which is how the first deploy of the two
    // new portals failed its health check.
    SoftphoneIntentsService,
    SoftphoneCallsService,
    SoftphoneBridgeService,
    SoftphoneDirectoryGuard,
  ],
})
export class SoftphoneModule {}
