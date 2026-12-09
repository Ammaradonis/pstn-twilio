import { Body, Controller, Header, HttpCode, Logger, Post, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { PstnProvider } from '@pstn-twilio/shared';

import { SoftphoneDirectoryGuard } from '../softphone/softphone-directory.guard';
import { SoftphoneIntentsService } from '../softphone/softphone-intents.service';
import { SoftphoneConfig } from '../softphone/softphone.config';

import {
  inboundExtensionXml,
  notFoundDocument,
  outboundExtensionXml,
  type InboundAuthorization,
} from './pstn-dialplan.xml';
import { PstnInboundService } from './pstn-inbound.service';
import { PstnConfig } from './pstn.config';
import { BROWSER_CONTEXT, carrierContextFor, providerForCarrierContext } from './pstn.registry';

/**
 * The second `mod_xml_curl` dialplan binding — the one that serves VoIP.ms and
 * Telnyx.
 *
 * It exists as a *separate binding* rather than an edit to the BulkVS controller
 * for one reason: the existing binding's output must stay byte-identical for every
 * BulkVS call. FreeSWITCH asks bindings in order and moves to the next one when an
 * answer is `<result status="not found"/>`, so this controller can be inserted
 * first and still leave the BulkVS path untouched:
 *
 *   * For a `softphone-internal` call it looks the intent up **without consuming
 *     it** (`providerForIntent`). If the intent belongs to BulkVS it returns "not
 *     found" immediately and the existing binding handles it exactly as before.
 *   * For a `voipms-carrier` / `telnyx-carrier` call it authorizes the DID against
 *     our inventory and returns a ring plan, or refuses.
 *
 * Authentication is the same HTTP Basic secret as the directory binding, because
 * `mod_xml_curl` cannot sign a body. Every failure returns "not found" with HTTP
 * 200 — never a 5xx, which would make FreeSWITCH retry and turn a clean refusal
 * into a retry storm.
 */
@Controller('pstn/dialplan')
@UseGuards(SoftphoneDirectoryGuard)
export class PstnDialplanController {
  private readonly logger = new Logger(PstnDialplanController.name);

  constructor(
    private readonly intents: SoftphoneIntentsService,
    private readonly inbound: PstnInboundService,
    private readonly softphoneConfig: SoftphoneConfig,
    private readonly config: PstnConfig,
  ) {}

  @Post()
  @HttpCode(200)
  @Header('Content-Type', 'text/xml; charset=utf-8')
  @Throttle({ short: { limit: 300, ttl: 60_000 } })
  async lookup(@Body() body: Record<string, string | undefined>): Promise<string> {
    try {
      if (body?.['section'] !== 'dialplan') return notFoundDocument();
      const context = body['Hunt-Context'] ?? body['Caller-Context'] ?? '';
      if (!context) return notFoundDocument();

      // ---- inbound from a carrier -------------------------------------------
      const carrierProvider = providerForCarrierContext(context);
      if (carrierProvider) return await this.handleInbound(carrierProvider, body);

      // ---- outbound from a browser ------------------------------------------
      if (context !== BROWSER_CONTEXT) return notFoundDocument();
      return await this.handleOutbound(body);
    } catch (error) {
      this.logger.warn(
        `PSTN dialplan lookup failed closed: ${error instanceof Error ? error.message : 'unknown'}`,
      );
      return notFoundDocument();
    }
  }

  private async handleInbound(
    provider: PstnProvider,
    body: Record<string, string | undefined>,
  ): Promise<string> {
    const called = body['Hunt-Destination-Number'] ?? body['Caller-Destination-Number'] ?? '';
    const caller =
      body['Caller-Caller-ID-Number'] ??
      body['variable_effective_caller_id_number'] ??
      body['variable_sip_from_user'] ??
      '';
    const providerCallId = body['Unique-ID'] ?? body['variable_uuid'] ?? '';

    const decision = await this.inbound.authorize({
      provider,
      calledNumber: called,
      callerNumber: caller,
      providerCallId,
      domain: this.softphoneConfig.env.sipDomain,
    });

    if (!decision.ok) {
      this.logger.warn(
        `Inbound ${provider} call refused at the switch: ${decision.reason} (context ${carrierContextFor(provider)})`,
      );
      return notFoundDocument();
    }
    return decision.xml;
  }

  private async handleOutbound(body: Record<string, string | undefined>): Promise<string> {
    const intentId = body['variable_sip_h_X-Pstn-Intent'] ?? '';
    const sipUsername = body['variable_sip_auth_username'] ?? '';

    // Peek before authorizing. This is what makes it safe to put this binding in
    // front of the BulkVS one: a BulkVS intent is never touched here.
    const intentProvider = await this.intents.providerForIntent(intentId);
    if (intentProvider !== 'VOIPMS' && intentProvider !== 'TELNYX') return notFoundDocument();

    const destination = body['Hunt-Destination-Number'] ?? body['Caller-Destination-Number'] ?? '';
    const providerCallId = body['Unique-ID'] ?? body['variable_uuid'] ?? '';

    const result = await this.intents.authorizeSwitchCall({
      intentId,
      sipUsername,
      destination,
      providerCallId,
    });

    if (!result.ok || result.provider !== intentProvider) {
      if (!result.ok) {
        this.logger.warn(`PSTN call refused at the switch: ${result.reason}`);
      }
      return notFoundDocument();
    }

    const xml = outboundExtensionXml({
      provider: result.provider as PstnProvider,
      callId: providerCallId,
      intentId: result.intentId,
      deviceId: result.deviceId,
      callerIdE164: result.callerIdE164,
      destinationE164: result.destinationE164,
      domain: this.softphoneConfig.env.sipDomain,
      maxCallMinutes: Math.ceil(this.config.maxCallSeconds / 60),
      record: result.recordCall,
    });
    if (!xml) {
      this.logger.error('Authorized PSTN call had a value that failed the XML safety check');
      return notFoundDocument();
    }

    this.logger.log(`PSTN call authorized at the switch for intent ${result.intentId}`);
    return xml;
  }
}

/** Re-exported so tests can assert the shape without importing the service. */
export { inboundExtensionXml, type InboundAuthorization };
