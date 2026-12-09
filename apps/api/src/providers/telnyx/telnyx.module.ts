import { Module } from '@nestjs/common';

import { AuditModule } from '../../audit/audit.module';
import { PrismaModule } from '../../prisma/prisma.module';
import { PstnModule } from '../pstn.module';

import { TelnyxApiClient } from './telnyx-api.client';
import { TelnyxWebhooksController } from './telnyx-webhooks.controller';
import { TelnyxController } from './telnyx.controller';
import { TelnyxService } from './telnyx.service';

/**
 * The Telnyx integration.
 *
 * Independent of `voipms/` by construction: nothing is imported from it, and the
 * only shared surface is `PstnModule`. Missing Telnyx configuration leaves the
 * module loaded but inert, exactly as the VoIP.ms one does.
 */
@Module({
  imports: [PrismaModule, AuditModule, PstnModule],
  controllers: [TelnyxController, TelnyxWebhooksController],
  providers: [TelnyxApiClient, TelnyxService],
  exports: [TelnyxService],
})
export class TelnyxModule {}
