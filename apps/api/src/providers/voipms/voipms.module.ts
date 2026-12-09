import { Module } from '@nestjs/common';

import { AuditModule } from '../../audit/audit.module';
import { PrismaModule } from '../../prisma/prisma.module';
import { PstnModule } from '../pstn.module';

import { VoipmsApiClient } from './voipms-api.client';
import { VoipmsWebhooksController } from './voipms-webhooks.controller';
import { VoipmsController } from './voipms.controller';
import { VoipmsService } from './voipms.service';

/**
 * The VoIP.ms integration.
 *
 * It imports `PstnModule` (shared FreeSWITCH/inventory/messaging) and nothing from
 * `telnyx/`. Missing VoIP.ms configuration leaves this module loaded but inert:
 * `VoipmsApiClient.configured` is false, health reports `not_configured`, and a
 * sync returns a skipped result with a readable reason instead of throwing.
 */
@Module({
  imports: [PrismaModule, AuditModule, PstnModule],
  controllers: [VoipmsController, VoipmsWebhooksController],
  providers: [VoipmsApiClient, VoipmsService],
  exports: [VoipmsService],
})
export class VoipmsModule {}
