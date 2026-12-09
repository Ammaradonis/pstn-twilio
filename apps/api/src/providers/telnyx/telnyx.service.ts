import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import type { TelephonyProvider } from '@prisma/client';
import {
  normalizePstnDestination,
  pstnE164,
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

import { TelnyxApiClient, TelnyxApiError, describeTelnyxError } from './telnyx-api.client';

/**
 * Telnyx: inventory, messaging, webhook processing and health.
 *
 * The carrier-specific facts that shape this file, all read from the live account:
 *
 *  - A **credential SIP connection** carries the trunk. Its username/password are a
 *    separate pair from `TELNYX_API_KEY`, and only the SIP pair goes to FreeSWITCH.
 *  - An **outbound voice profile** governs whether outbound calls are allowed at
 *    all: destination whitelist, concurrent-call limit, daily spend limit and
 *    service plan. The health check reads it rather than assuming it, because a
 *    funded account with an unassigned profile cannot place a single call.
 *  - **A number must be assigned to the connection** for inbound calls to arrive at
 *    it. The sync records the connection each number is attached to, so
 *    "not routed" is a visible state rather than a mystery.
 */

const PROVIDER: PstnProvider = 'TELNYX';

@Injectable()
export class TelnyxService {
  private readonly logger = new Logger(TelnyxService.name);

  constructor(
    private readonly client: TelnyxApiClient,
    private readonly config: PstnConfig,
    private readonly prisma: PrismaService,
    private readonly numbers: PstnNumbersService,
    private readonly messages: PstnMessagesService,
    private readonly freeSwitch: PstnFreeswitchHealthService,
    private readonly audit: AuditService,
  ) {}

  // --------------------------------------------------------------- inventory

  async syncNumbers(
    userId: string,
    actor?: { ipAddress?: string; userAgent?: string },
  ): Promise<PstnNumberSyncResultDto> {
    if (!this.client.configured) {
      return this.numbers.skipped(
        PROVIDER,
        'TELNYX_API_KEY is not configured, so the number inventory cannot be read.',
      );
    }
    let phoneNumbers;
    try {
      phoneNumbers = await this.client.listPhoneNumbers();
    } catch (error) {
      const message = describeTelnyxError(error);
      this.logger.warn(`Telnyx number sync skipped: ${message}`);
      return this.numbers.skipped(PROVIDER, message);
    }

    const rows: ProviderNumberRow[] = phoneNumbers.map((number) => ({
      providerNumberId: number.id,
      e164: number.e164,
      friendlyName: number.e164,
      countryCode: number.country,
      voice: number.voice,
      // Messaging requires a messaging profile association as well as an SMS
      // capability: a number with `sms` but no profile cannot send.
      sms: number.sms,
      mms: number.mms,
      active: (number.status ?? 'active').toLowerCase() !== 'inactive',
      routing: number.connectionId,
      accountId: number.connectionId,
      metadata: {
        messagingProfileId: number.messagingProfileId,
        numberType: number.numberType,
        status: number.status,
        raw: number.raw,
      },
    }));

    return this.numbers.applySync({ provider: PROVIDER, ownerUserId: userId, rows, actor });
  }

  // ---------------------------------------------------------------- messaging

  async sendMessage(userId: string, input: PstnSendMessageInput): Promise<PstnMessageDto> {
    if (!this.config.enabled(PROVIDER)) {
      throw new BadRequestException({
        message: 'Telnyx messaging is switched off on this server.',
        reason: 'provider_disabled',
      });
    }
    const number = await this.numbers.require(userId, PROVIDER, input.phoneNumberId);
    if (!number.capabilitiesSms || !number.smsEnabled) {
      throw new BadRequestException({
        message: 'That number does not report SMS capability on Telnyx.',
        reason: 'messaging_unsupported',
      });
    }
    const profile =
      this.config.telnyxMessagingProfileId ?? messagingProfileFrom(number.providerMetadata);
    if (!profile) {
      throw new BadRequestException({
        message:
          'That number has no Telnyx messaging profile, so messages cannot be sent from it. Assign one in the Telnyx portal, then re-sync numbers.',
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
      const result = await this.client.sendMessage({
        from: number.phoneNumberE164,
        to: destination.normalized,
        text: body,
        messagingProfileId: profile,
      });
      const sent = await this.messages.recordOutbound({
        provider: PROVIDER,
        direction: 'OUTBOUND',
        fromE164: number.phoneNumberE164,
        toE164: destination.normalized,
        body,
        status: mapTelnyxStatus(result.status),
        numberId: number.id,
        userId,
        providerMessageId: result.providerMessageId ?? `local-${queued.id}`,
        providerMetadata: { providerStatus: result.status, messagingProfileId: profile },
        sentAt: new Date(),
      });
      await this.audit
        .log({
          userId,
          action: 'pstn.telnyx.message_sent',
          entityType: 'SoftphoneMessage',
          entityId: sent.id,
          metadata: { numberId: number.id, providerMessageId: result.providerMessageId },
        })
        .catch(() => undefined);
      return sent;
    } catch (error) {
      const message = describeTelnyxError(error);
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
   * Processes one inbound webhook delivery.
   *
   * Order matters: verify first, then persist, then act. A callback that fails
   * verification is stored with `signatureValid = false` by the caller and never
   * acted on, so an unauthenticated post cannot create a message.
   */
  async handleWebhook(input: {
    eventType: string;
    payload: Record<string, unknown>;
  }): Promise<{ accepted: boolean; reason: string }> {
    const { eventType, payload } = input;

    if (eventType === 'message.received') {
      const data = (payload['data'] ?? {}) as Record<string, unknown>;
      const body = (data['payload'] ?? {}) as Record<string, unknown>;
      const from = (body['from'] as Record<string, unknown> | undefined)?.['phone_number'];
      const to = Array.isArray(body['to'])
        ? ((body['to'][0] as Record<string, unknown> | undefined)?.['phone_number'] as unknown)
        : undefined;
      const text = typeof body['text'] === 'string' ? body['text'] : null;
      const providerMessageId = typeof data['id'] === 'string' ? data['id'] : null;
      const receivedAt =
        typeof data['occurred_at'] === 'string' ? new Date(data['occurred_at']) : new Date();

      if (typeof from !== 'string' || typeof to !== 'string' || text === null) {
        return { accepted: false, reason: 'malformed' };
      }

      const our = await this.prisma.softphoneNumber.findFirst({
        where: { phoneNumberE164: pstnE164(to) ?? to, provider: PROVIDER as TelephonyProvider },
        select: { id: true, userId: true },
      });
      if (!our?.userId) return { accepted: false, reason: 'unknown-number' };

      await this.messages.recordInbound({
        provider: PROVIDER,
        direction: 'INBOUND',
        fromE164: pstnE164(from) ?? from,
        toE164: pstnE164(to) ?? to,
        body: text,
        status: 'RECEIVED',
        numberId: our.id,
        userId: our.userId,
        providerMessageId,
        providerMetadata: { eventType },
        receivedAt: Number.isNaN(receivedAt.getTime()) ? new Date() : receivedAt,
      });
      return { accepted: true, reason: 'stored' };
    }

    if (eventType === 'message.sent' || eventType === 'message.finalized') {
      const data = (payload['data'] ?? {}) as Record<string, unknown>;
      const providerMessageId = typeof data['id'] === 'string' ? data['id'] : null;
      const payloadBody = (data['payload'] ?? {}) as Record<string, unknown>;
      const status = typeof payloadBody['status'] === 'string' ? payloadBody['status'] : null;
      if (!providerMessageId || !status) return { accepted: false, reason: 'malformed' };

      await this.prisma.softphoneMessage
        .updateMany({
          where: {
            provider: PROVIDER as TelephonyProvider,
            providerMessageId,
          },
          data: {
            status: mapTelnyxStatus(status),
            errorDetail:
              typeof payloadBody['errors'] === 'object' && payloadBody['errors']
                ? JSON.stringify(payloadBody['errors']).slice(0, 300)
                : null,
          },
        })
        .catch(() => undefined);
      return { accepted: true, reason: 'status-updated' };
    }

    // Every other Telnyx event type (call.*, etc.) is acknowledged and ignored:
    // this endpoint is the messaging webhook, and call state comes from FreeSWITCH.
    return { accepted: true, reason: 'ignored' };
  }

  // ------------------------------------------------------------------ health

  async health(): Promise<PstnHealthDto> {
    const checks: PstnCheck[] = [];

    if (!this.config.enabled(PROVIDER)) {
      checks.push({
        name: 'Provider switch',
        state: 'disabled',
        detail: 'PSTN_TELNYX_ENABLED is false, so every Telnyx call and message is refused.',
      });
      return finish(checks);
    }

    checks.push({
      name: 'API credentials',
      state: this.client.configured ? 'ok' : 'not_configured',
      detail: this.client.configured
        ? 'A Telnyx API key is present.'
        : 'TELNYX_API_KEY is not set, so the account cannot be read.',
    });

    let balance: string | null = null;
    if (this.client.configured) {
      try {
        const result = await this.client.getBalance();
        balance = result.availableCredit;
        checks.push({
          name: 'API authentication',
          state: 'ok',
          detail: `Telnyx accepted the API key${result.availableCredit ? ` (available credit ${result.availableCredit} ${result.currency ?? 'USD'})` : ''}.`,
        });
      } catch (error) {
        checks.push({
          name: 'API authentication',
          state:
            error instanceof TelnyxApiError
              ? error.status === 401 || error.status === 403
                ? 'authentication_failed'
                : error.status === 0
                  ? 'api_unreachable'
                  : 'account_issue'
              : 'api_unreachable',
          detail: describeTelnyxError(error),
        });
      }
    }

    // The SIP connection and its outbound voice profile: the two things that decide
    // whether a call can leave the building.
    if (this.client.configured) {
      try {
        const connectionId = this.config.telnyxConnectionId;
        const connection = connectionId ? await this.client.getConnection(connectionId) : null;
        checks.push({
          name: 'SIP connection',
          state: connection
            ? connection.active
              ? 'ok'
              : 'configuration_invalid'
            : 'not_configured',
          detail: connection
            ? connection.active
              ? `Connection "${connection.name}" is active (${connection.recordType ?? 'credential'}).`
              : `Connection "${connection.name}" exists but is disabled.`
            : connectionId
              ? 'TELNYX_CONNECTION_ID does not name a connection on this account.'
              : 'TELNYX_CONNECTION_ID is not set, so the trunk cannot be described.',
        });

        const profileId =
          this.config.telnyxOutboundVoiceProfileId ?? connection?.outboundVoiceProfileId ?? null;
        if (profileId) {
          const profiles = await this.client.listOutboundVoiceProfiles();
          const profile = profiles.find((entry) => entry.id === profileId) ?? null;
          checks.push({
            name: 'Outbound voice profile',
            state: profile ? (profile.enabled ? 'ok' : 'configuration_invalid') : 'not_configured',
            detail: profile
              ? `Profile "${profile.name}" allows ${profile.whitelistedDestinations.join(', ') || 'no destinations'}` +
                `${profile.concurrentCallLimit ? `, ${profile.concurrentCallLimit} concurrent calls` : ''}` +
                `${profile.dailySpendLimitEnabled ? `, daily limit ${profile.dailySpendLimit}` : ''}.`
              : 'The outbound voice profile is not assigned, so outbound calls are refused by Telnyx.',
          });
        } else {
          checks.push({
            name: 'Outbound voice profile',
            state: 'not_configured',
            detail:
              'The SIP connection has no outbound voice profile assigned. Telnyx refuses outbound calls without one.',
          });
        }
      } catch (error) {
        checks.push({
          name: 'SIP connection',
          state: 'account_issue',
          detail: describeTelnyxError(error),
        });
      }
    }

    const localCount = await this.prisma.softphoneNumber
      .count({ where: { provider: PROVIDER as TelephonyProvider } })
      .catch(() => 0);
    checks.push({
      name: 'DID inventory',
      state: localCount > 0 ? 'ok' : 'no_numbers',
      detail:
        localCount > 0
          ? `${localCount} Telnyx number(s) are stored.`
          : 'This Telnyx account currently has no phone numbers, so there is no caller ID to present and no inbound DID to receive. Buy a number in the Telnyx portal and re-sync.',
    });

    if (localCount > 0) {
      const unrouted = await this.prisma.softphoneNumber
        .count({
          where: {
            provider: PROVIDER as TelephonyProvider,
            OR: [{ userId: null }, { inboundEnabled: false }, { providerRouting: null }],
          },
        })
        .catch(() => 0);
      if (unrouted > 0) {
        checks.push({
          name: 'Inbound routing',
          state: 'number_not_routed',
          detail: `${unrouted} number(s) have no connection assignment, no owner, or inbound switched off. An inbound call to them cannot arrive.`,
        });
      }
    }

    const smsCapable = await this.prisma.softphoneNumber
      .count({
        where: { provider: PROVIDER as TelephonyProvider, capabilitiesSms: true, smsEnabled: true },
      })
      .catch(() => 0);
    checks.push({
      name: 'Messaging',
      state: smsCapable > 0 ? 'ok' : 'messaging_unsupported',
      detail:
        smsCapable > 0
          ? `${smsCapable} number(s) report SMS capability.`
          : 'No Telnyx number on this account reports SMS, so the messages screen is read-only.',
    });

    checks.push({
      name: 'Webhook signature',
      state: this.config.telnyxWebhookPublicKey ? 'ok' : 'not_configured',
      detail: this.config.telnyxWebhookPublicKey
        ? 'An Ed25519 public key is configured, so inbound webhooks are verified.'
        : 'TELNYX_WEBHOOK_PUBLIC_KEY is not set, so every inbound webhook is refused (fail closed).',
    });

    checks.push(...(await this.freeSwitch.switchChecks(PROVIDER)));

    if (balance !== null) {
      this.logger.debug(`Telnyx available credit: ${balance}`);
    }
    return finish(checks);
  }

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
  return {
    provider: PROVIDER,
    healthy,
    summary: healthy
      ? 'Configuration, authentication, the SIP connection and the gateway all report ready. That still does not prove a PSTN call completes; place one test call.'
      : (blocking[0]?.detail ?? 'One or more checks are not ready.'),
    checks,
    checkedAt: new Date().toISOString(),
  };
}

/** Telnyx statuses → this application's message vocabulary. */
function mapTelnyxStatus(status: string): PstnMessageDto['status'] {
  switch (status.toLowerCase()) {
    case 'queued':
      return 'QUEUED';
    case 'sending':
    case 'sent':
      return 'SENT';
    case 'delivered':
      return 'DELIVERED';
    case 'failed':
    case 'delivery_failed':
      return 'FAILED';
    case 'undelivered':
    case 'delivery_unconfirmed':
      return 'UNDELIVERED';
    case 'received':
      return 'RECEIVED';
    default:
      return 'SENT';
  }
}

function messagingProfileFrom(metadata: unknown): string | null {
  if (!metadata || typeof metadata !== 'object') return null;
  const value = (metadata as Record<string, unknown>)['messagingProfileId'];
  return typeof value === 'string' && value ? value : null;
}
