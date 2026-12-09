import { Module } from '@nestjs/common';

import { AuditModule } from '../audit/audit.module';
import { PrismaModule } from '../prisma/prisma.module';
import { RealtimeModule } from '../realtime/realtime.module';
import { RecordingsModule } from '../recordings/recordings.module';
import { SoftphoneModule } from '../softphone/softphone.module';

import { PstnCallsService } from './pstn-calls.service';
import { PstnDialplanController } from './pstn-dialplan.controller';
import { PstnFreeswitchHealthService } from './pstn-freeswitch-health.service';
import { PstnHealthController } from './pstn-health.controller';
import { PstnInboundService } from './pstn-inbound.service';
import { PstnMessagesService } from './pstn-messages.service';
import { PstnNumbersService } from './pstn-numbers.service';
import { PstnRecordingsService, PstnRegistrationService } from './pstn-registration.service';
import { PstnWebhookEventsService } from './pstn-webhook-events.service';
import { PstnConfig } from './pstn.config';

/**
 * The shared half of the two carrier softphones.
 *
 * What lives here is everything VoIP.ms and Telnyx have in common: number
 * inventory, the provider-scoped call view, message storage, the webhook ledger,
 * recording playback, device registration, and the FreeSWITCH probes. What does
 * *not* live here is anything that names a carrier — that is in `voipms/` and
 * `telnyx/`, which import this module and never each other.
 *
 * Consequence, and it is the point: a failure in one provider module cannot stop
 * the other module from loading, and neither can stop Twilio, SignalWire or BulkVS.
 * Every service here is inert without its own configuration.
 */
@Module({
  imports: [PrismaModule, AuditModule, RecordingsModule, RealtimeModule, SoftphoneModule],
  controllers: [PstnDialplanController, PstnHealthController],
  providers: [
    PstnConfig,
    PstnNumbersService,
    PstnCallsService,
    PstnInboundService,
    PstnMessagesService,
    PstnWebhookEventsService,
    PstnRecordingsService,
    PstnRegistrationService,
    PstnFreeswitchHealthService,
  ],
  exports: [
    PstnConfig,
    PstnNumbersService,
    PstnCallsService,
    PstnInboundService,
    PstnMessagesService,
    PstnWebhookEventsService,
    PstnRecordingsService,
    PstnRegistrationService,
    PstnFreeswitchHealthService,
  ],
})
export class PstnModule {}
