import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import type { TelephonyProvider } from '@prisma/client';
import {
  normalizePstnDestination,
  type PstnCheck,
  type PstnHealthDto,
  type PstnMessageDto,
  type PstnNumberSyncResultDto,
  type PstnProvider,
  type PstnSendMessageInput,
} from '@pstn-twilio/shared';

import { AuditService } from '../../audit/audit.service';
import { PrismaService } from '../../prisma/prisma.service';
import { PstnFreeswitchHealthService } from '../pstn-freeswitch-health.service';
import { PstnMessagesService } from '../pstn-messages.service';
import { PstnNumbersService, type ProviderNumberRow } from '../pstn-numbers.service';
import { PstnConfig } from '../pstn.config';

import { VoipmsApiClient, VoipmsApiError, describeStatus } from './voipms-api.client';

/**
 * VoIP.ms: inventory, messaging and health.
 *
 * The call path is not here. Outbound calls are authorized by the shared intent
 * service and routed by `PstnDialplanController` to `sofia/gateway/voipms_gateway`;
 * inbound calls are authorized by `PstnInboundService`. This service owns the three
 * things that are genuinely provider-specific: reading the account's DIDs, sending
 * and receiving messages, and saying honestly what state the account is in.
 */

const PROVIDER: PstnProvider = 'VOIPMS';

@Injectable()
export class VoipmsService {
  private readonly logger = new Logger(VoipmsService.name);

  constructor(
    private readonly client: VoipmsApiClient,
    private readonly config: PstnConfig,
    private readonly prisma: PrismaService,
    private readonly numbers: PstnNumbersService,
    private readonly messages: PstnMessagesService,
    private readonly freeSwitch: PstnFreeswitchHealthService,
    private readonly audit: AuditService,
  ) {}

  // --------------------------------------------------------------- inventory

  /** True when the callback URL secret is present, so `ping` can be honest. */
  get webhookConfigured(): boolean {
    return this.config.voipmsWebhookSecret !== null;
  }

  /**
   * Pulls the DID list and applies it. Idempotent, and it never purchases,
   * releases or re-routes anything: the provider's routing is stored as text and
   * shown, not changed.
   */
  async syncNumbers(
    userId: string,
    actor?: { ipAddress?: string; userAgent?: string },
  ): Promise<PstnNumberSyncResultDto> {
    if (!this.client.configured) {
      return this.numbers.skipped(
        PROVIDER,
        'VoIP.ms API credentials are not configured. Set VOIP_MS_API_USERNAME (the account email) and VOIP_MS_API_PASSWORD.',
      );
    }
    let dids;
    try {
      dids = await this.client.getDidsInfo();
    } catch (error) {
      const message =
        error instanceof VoipmsApiError
          ? describeStatus(error.status)
          : 'VoIP.ms could not be reached.';
      this.logger.warn(`VoIP.ms number sync skipped: ${message}`);
      return this.numbers.skipped(PROVIDER, message);
    }

    const rows: ProviderNumberRow[] = dids.map((did) => ({
      providerNumberId: did.didId ?? did.did,
      e164: did.did,
      friendlyName: did.description ?? did.did,
      countryCode: did.country ?? (did.did.startsWith('+1') ? 'US' : null),
      voice: true,
      // Messaging is advertised only when the DID itself reports it as available
      // *and* enabled. VoIP.ms provisions SMS per DID; a missing flag is a no.
      sms: did.smsAvailable && did.smsEnabled,
      mms: did.mmsAvailable,
      active: (did.state ?? 'active').toLowerCase() !== 'inactive',
      routing: did.routing,
      accountId: null,
      metadata: { pop: did.pop, billingType: did.billingType, state: did.state, raw: did.raw },
    }));

    return this.numbers.applySync({ provider: PROVIDER, ownerUserId: userId, rows, actor });
  }

  // ---------------------------------------------------------------- messaging

  async sendMessage(userId: string, input: PstnSendMessageInput): Promise<PstnMessageDto> {
    if (!this.config.enabled(PROVIDER)) {
      throw new BadRequestException({
        message: 'VoIP.ms messaging is switched off on this server.',
        reason: 'provider_disabled',
      });
    }
    const number = await this.numbers.require(userId, PROVIDER, input.phoneNumberId);
    if (!number.capabilitiesSms || !number.smsEnabled) {
      throw new BadRequestException({
        message: 'That number does not have SMS provisioned on VoIP.ms.',
        reason: 'messaging_unsupported',
      });
    }

    const destination = normalizePstnDestination(input.toNumber, {
      allowInternational: this.config.allowInternational(PROVIDER),
      allowedCountryCodes: this.config.permittedCountryCodes,
    });
    if (!destination.allowed || !destination.normalized) {
      throw new BadRequestException({
        message: destination.message,
        reason: destination.reason ?? 'invalid_destination',
      });
    }

    const body = input.body.trim();
    if (body.length === 0 || body.length > 1600) {
      throw new BadRequestException('A message must be between 1 and 1600 characters.');
    }

    // Persisted before the call so a crash between send and store still leaves a
    // record of an attempt that may have been billed.
    const queued = await this.messages.recordOutbound({
      provider: PROVIDER,
      direction: 'OUTBOUND',
      fromE164: number.phoneNumberE164,
      toE164: destination.normalized,
      body,
      status: 'QUEUED',
      numberId: number.id,
      userId,
      sentAt: new Date(),
    });

    try {
      const result = await this.client.sendSms({
        did: number.phoneNumberE164.replace(/^\+/, ''),
        destination: destination.normalized.replace(/^\+/, ''),
        message: body,
      });
      const sent = await this.messages.recordOutbound({
        provider: PROVIDER,
        direction: 'OUTBOUND',
        fromE164: number.phoneNumberE164,
        toE164: destination.normalized,
        body,
        status: 'SENT',
        numberId: number.id,
        userId,
        providerMessageId: result.providerMessageId ?? `local-${queued.id}`,
        providerMetadata: { providerStatus: result.status },
        sentAt: new Date(),
      });
      await this.audit
        .log({
          userId,
          action: 'pstn.voipms.message_sent',
          entityType: 'SoftphoneMessage',
          entityId: sent.id,
          metadata: { numberId: number.id, providerMessageId: result.providerMessageId },
        })
        .catch(() => undefined);
      return sent;
    } catch (error) {
      const message =
        error instanceof VoipmsApiError
          ? describeStatus(error.status)
          : 'VoIP.ms could not be reached.';
      await this.prisma.softphoneMessage
        .update({
          where: { id: queued.id },
          data: { status: 'FAILED', errorDetail: message.slice(0, 300) },
        })
        .catch(() => undefined);
      throw new BadRequestException({ message, reason: 'provider_error' });
    }
  }

  /**
   * Handles an inbound SMS callback.
   *
   * VoIP.ms cannot sign a callback body, so the URL carries an unguessable secret
   * (compared timing-safely here). The callback may arrive as GET *or* POST
   * depending on how it was configured, so both shapes are accepted and the
   * parameters are read from the union.
   */
  async handleInboundMessage(input: {
    params: Record<string, string>;
    secret: string | null;
  }): Promise<{ accepted: boolean; reason: string }> {
    const expected = this.config.voipmsWebhookSecret;
    if (!expected) {
      return { accepted: false, reason: 'not-configured' };
    }
    if (!input.secret || !timingSafeEqual(input.secret, expected)) {
      return { accepted: false, reason: 'bad-secret' };
    }

    const raw = input.params;
    const to = pick(raw, ['to', 'dst', 'did', 'to_number']);
    const from = pick(raw, ['from', 'src', 'from_number']);
    const body = pick(raw, ['message', 'body', 'text']);
    const providerMessageId = pick(raw, ['id', 'sms_id', 'message_id']);

    if (!to || !from || body === null) {
      return { accepted: false, reason: 'malformed' };
    }

    const ourNumber = await this.prisma.softphoneNumber.findFirst({
      where: {
        phoneNumberE164: to.startsWith('+') ? to : `+${to.replace(/[^\d]/g, '')}`,
        provider: PROVIDER as TelephonyProvider,
      },
      select: { id: true, userId: true },
    });
    if (!ourNumber?.userId) {
      this.logger.warn('Inbound VoIP.ms SMS for a number that is not on this account was ignored');
      return { accepted: false, reason: 'unknown-number' };
    }

    await this.messages.recordInbound({
      provider: PROVIDER,
      direction: 'INBOUND',
      fromE164: from.startsWith('+') ? from : `+${from.replace(/[^\d]/g, '')}`,
      toE164: to.startsWith('+') ? to : `+${to.replace(/[^\d]/g, '')}`,
      body: body ?? '',
      status: 'RECEIVED',
      numberId: ourNumber.id,
      userId: ourNumber.userId,
      providerMessageId: providerMessageId ?? null,
      providerMetadata: { callbackKeys: Object.keys(raw).slice(0, 20) },
      receivedAt: new Date(),
    });

    return { accepted: true, reason: 'stored' };
  }

  // ------------------------------------------------------------------ health

  async health(): Promise<PstnHealthDto> {
    const checks: PstnCheck[] = [];

    if (!this.config.enabled(PROVIDER)) {
      checks.push({
        name: 'Provider switch',
        state: 'disabled',
        detail: 'PSTN_VOIPMS_ENABLED is false, so every VoIP.ms call and message is refused.',
      });
      return finish(checks);
    }

    // 1. Configuration.
    const configured = this.client.configured;
    checks.push({
      name: 'API credentials',
      state: configured ? 'ok' : 'not_configured',
      detail: configured
        ? 'An API username and password are present.'
        : this.config.voipmsApiTokenPresentButUnusable
          ? 'VOIP_MS_API_TOKEN is set but is not an account email, so the API cannot be used. Set VOIP_MS_API_USERNAME to the VoIP.ms account email.'
          : 'VOIP_MS_API_USERNAME and VOIP_MS_API_PASSWORD are not both set.',
    });

    // 2. Authentication and the IP allow-list.
    if (configured) {
      try {
        const result = await this.client.getBalance();
        checks.push({
          name: 'API authentication',
          state: 'ok',
          detail: `VoIP.ms accepted the credentials${result.balance ? ` (balance ${result.balance} ${result.currency ?? 'USD'})` : ''}.`,
        });
      } catch (error) {
        const status = error instanceof VoipmsApiError ? error.status : 'network';
        const egress = await this.client.getEgressIp().catch(() => null);
        checks.push({
          name: 'API authentication',
          state:
            status === 'ip_not_enabled' || status === 'ip_not_allowed'
              ? 'configuration_invalid'
              : status === 'invalid_credentials'
                ? 'authentication_failed'
                : status === 'network'
                  ? 'api_unreachable'
                  : 'account_issue',
          detail:
            (error instanceof VoipmsApiError
              ? describeStatus(error.status)
              : 'VoIP.ms could not be reached.') +
            (status === 'ip_not_enabled' && egress ? ` Add ${egress} in the portal.` : ''),
          code: typeof status === 'string' ? status : null,
        });
      }
    }

    // 3. Numbers.
    const localCount = await this.prisma.softphoneNumber
      .count({ where: { provider: PROVIDER as TelephonyProvider } })
      .catch(() => 0);
    checks.push({
      name: 'DID inventory',
      state: localCount > 0 ? 'ok' : 'no_numbers',
      detail:
        localCount > 0
          ? `${localCount} VoIP.ms number(s) are stored. Run a sync after any account change.`
          : 'No VoIP.ms numbers are stored yet. Run "Sync numbers" once the API is usable.',
    });

    const unrouted = await this.prisma.softphoneNumber
      .count({
        where: {
          provider: PROVIDER as TelephonyProvider,
          OR: [{ userId: null }, { inboundEnabled: false }],
        },
      })
      .catch(() => 0);
    if (unrouted > 0) {
      checks.push({
        name: 'Inbound routing',
        state: 'number_not_routed',
        detail: `${unrouted} number(s) have no owner or have inbound switched off, so an inbound call to them is refused.`,
      });
    }

    // 4. Messaging.
    const smsCapable = await this.prisma.softphoneNumber
      .count({
        where: {
          provider: PROVIDER as TelephonyProvider,
          capabilitiesSms: true,
          smsEnabled: true,
        },
      })
      .catch(() => 0);
    checks.push({
      name: 'Messaging',
      state: smsCapable > 0 ? 'ok' : 'messaging_unsupported',
      detail:
        smsCapable > 0
          ? `${smsCapable} number(s) report SMS provisioned.`
          : 'No VoIP.ms number on this account reports SMS as provisioned and enabled, so the messages screen is read-only.',
    });

    // 5. The media server side.
    checks.push(...(await this.freeSwitch.switchChecks(PROVIDER)));

    return finish(checks);
  }

  /** Safe subset for the diagnostics page. Never a credential, never a full URL. */
  describeConfig() {
    return this.config.describe(PROVIDER);
  }
}

// ---------------------------------------------------------------------------

function finish(checks: PstnCheck[]): PstnHealthDto {
  const blocking = checks.filter((check) =>
    [
      'not_configured',
      'configuration_invalid',
      'authentication_failed',
      'api_unreachable',
      'disabled',
      'gateway_unregistered',
      'no_numbers',
    ].includes(check.state),
  );
  const healthy = blocking.length === 0;
  const summary = healthy
    ? 'Configuration, authentication and the SIP gateway all report ready. That still does not prove a PSTN call completes; place one test call.'
    : (blocking[0]?.detail ?? 'One or more checks are not ready.');
  return {
    provider: PROVIDER,
    healthy,
    summary,
    checks,
    checkedAt: new Date().toISOString(),
  };
}

export function pick(params: Record<string, string>, keys: string[]): string | null {
  for (const key of keys) {
    const value = params[key];
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
  }
  return null;
}

/** Constant-time string compare, so a callback secret cannot be guessed by timing. */
export function timingSafeEqual(supplied: string, expected: string): boolean {
  if (supplied.length !== expected.length) return false;
  let mismatch = 0;
  for (let index = 0; index < supplied.length; index += 1) {
    mismatch |= supplied.charCodeAt(index) ^ expected.charCodeAt(index);
  }
  return mismatch === 0;
}
