import { Module } from '@nestjs/common';

import { AuditModule } from '../audit/audit.module';
import { PrismaModule } from '../prisma/prisma.module';
import { RecordingsModule } from '../recordings/recordings.module';
import { RedisModule } from '../redis/redis.module';
import { SoftphoneConfig } from '../softphone/softphone.config';

import { BulkvsProvider } from './providers/bulkvs/bulkvs.provider';
import { FreeswitchProvider } from './providers/freeswitch/freeswitch.provider';
import { SignalwireProvider } from './providers/signalwire/signalwire.provider';
import { TelephonyProviderRegistry } from './providers/telephony-provider.registry';

/**
 * Provider adapters. Kept separate from `SoftphoneModule` so a future second carrier
 * can be added without touching the call-handling services, and so the dependency
 * graph shows plainly that the call path depends on FreeSWITCH and BulkVS only.
 */
@Module({
  imports: [PrismaModule, RedisModule, AuditModule, RecordingsModule],
  providers: [
    SoftphoneConfig,
    FreeswitchProvider,
    BulkvsProvider,
    SignalwireProvider,
    TelephonyProviderRegistry,
  ],
  exports: [FreeswitchProvider, BulkvsProvider, SignalwireProvider, TelephonyProviderRegistry],
})
export class TelephonyModule {}
