import { Injectable } from '@nestjs/common';
import type {
  SoftphoneDiagnosticCheckDto,
  SoftphoneDiagnosticsDto,
  SoftphoneProviderStatusDto,
} from '@pstn-twilio/shared';

import { PrismaService } from '../prisma/prisma.service';
import { RecordingStorageService } from '../recordings/recording-storage.service';
import { RedisService } from '../redis/redis.service';

import { SoftphoneBridgeService } from './softphone-bridge.service';
import { SoftphoneTurnService } from './softphone-turn.service';
import { SoftphoneConfig } from './softphone.config';

/**
 * Diagnostics for the new platform.
 *
 * The governing rule: **liveness, readiness and carrier connectivity are three
 * different things.** A green `/api/health` proves the Nest process is up; it proves
 * nothing about whether a call would connect. So this report separates:
 *
 *   - `module`: is the softphone subsystem switched on at all
 *   - `callingOperational`: every check that gates an outbound call is `ok`
 *   - `inboundOperational`: every check that gates an inbound call is `ok`
 *
 * and a `not-configured` state is never reported as `ok`. No secret, hostname or
 * environment value appears in the output; the config block is presence-and-shape
 * only (see `SoftphoneConfig.describeConfig`).
 */
@Injectable()
export class SoftphoneDiagnosticsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly config: SoftphoneConfig,
    private readonly turn: SoftphoneTurnService,
    private readonly bridge: SoftphoneBridgeService,
    private readonly storage: RecordingStorageService,
  ) {}

  async report(): Promise<SoftphoneDiagnosticsDto> {
    const checks: SoftphoneDiagnosticCheckDto[] = [];
    const now = new Date().toISOString();

    const push = (
      id: string,
      label: string,
      state: SoftphoneDiagnosticCheckDto['state'],
      detail: string,
      gates: SoftphoneDiagnosticCheckDto['gates'] = 'none',
    ) => checks.push({ id, label, state, detail, gates, observedAt: now });

    // --- Enablement -------------------------------------------------------
    if (!this.config.env.enabled) {
      push('module', 'Softphone module', 'not-configured', 'SOFTPHONE_ENABLED is off.', 'calling');
      push(
        'inbound.module',
        'Inbound routing',
        'not-configured',
        'SOFTPHONE_ENABLED is off.',
        'inbound',
      );
      return this.finish(checks);
    }
    push('module', 'Softphone module', 'ok', 'Enabled.');

    // --- WSS reachability configuration -----------------------------------
    if (this.config.env.wssUrl) {
      push('wss', 'SIP over WSS', 'ok', 'A wss:// URL is configured for browsers.', 'calling');
    } else {
      push(
        'wss',
        'SIP over WSS',
        'not-configured',
        'SOFTPHONE_WSS_URL is unset, so no browser can register.',
        'calling',
      );
    }

    // --- Bridge -----------------------------------------------------------
    if (!this.config.bridgeReady) {
      push(
        'bridge',
        'Call event bridge',
        'not-configured',
        'SOFTPHONE_BRIDGE_SECRET is unset: no call event can be received, so no call can be tracked.',
        'calling',
      );
    } else {
      const backlog = await this.bridge.backlog().catch(() => null);
      const lastEvent = await this.prisma.softphoneCallEvent
        .findFirst({
          orderBy: { receivedAt: 'desc' },
          select: { receivedAt: true, eventType: true },
        })
        .catch(() => null);

      const ageSeconds = lastEvent
        ? Math.round((Date.now() - lastEvent.receivedAt.getTime()) / 1000)
        : null;

      if (!lastEvent) {
        push(
          'bridge.events',
          'Recent call events',
          'degraded',
          'No call event has ever been received. Confirm the bridge is running next to FreeSWITCH.',
          'calling',
        );
      } else if (ageSeconds !== null && ageSeconds > 3600) {
        push(
          'bridge.events',
          'Recent call events',
          'degraded',
          `The last event (${lastEvent.eventType}) was ${Math.round(ageSeconds / 60)} min ago. That is normal on a quiet line; it is a problem only if calls are happening.`,
          'none',
        );
      } else {
        push(
          'bridge.events',
          'Recent call events',
          'ok',
          `Last event ${ageSeconds}s ago (${lastEvent.eventType}).`,
        );
      }

      if (backlog) {
        push(
          'bridge.queue',
          'Command queue',
          backlog.failedRecently > 0 ? 'degraded' : 'ok',
          `${backlog.pending} pending, ${backlog.failedRecently} failed in the last 15 min.`,
          backlog.pending > 20 ? 'calling' : 'none',
        );
      }
    }

    // --- Media server, as observed by the bridge --------------------------
    const media = await this.latestMediaServerReport().catch(() => null);
    if (!media) {
      push(
        'freeswitch',
        'FreeSWITCH reachability',
        'degraded',
        'The bridge has not reported the media server state yet.',
        'calling',
      );
      push(
        'freeswitch.gateway',
        'BulkVS SIP gateway',
        'degraded',
        'Not yet reported by the bridge.',
        'calling',
      );
    } else {
      push(
        'freeswitch',
        'FreeSWITCH reachability',
        media.reachable ? 'ok' : 'down',
        media.reachable
          ? `Event Socket connected${media.version ? `, version ${media.version}` : ''}.`
          : 'The Event Socket is not connected, so no call can complete and no state can be tracked.',
        'calling',
      );
      push(
        'freeswitch.gateway',
        'BulkVS SIP gateway',
        media.gatewayState === 'UP' || media.gatewayState === 'REGED'
          ? 'ok'
          : media.gatewayState
            ? 'down'
            : 'degraded',
        media.gatewayState
          ? `Gateway state: ${media.gatewayState}.`
          : 'No gateway state reported. For an IP-authenticated trunk this stays UP with no registration.',
        'calling',
      );
      push(
        'freeswitch.registrations',
        'Registered devices',
        (media.registrations ?? 0) > 0 ? 'ok' : 'degraded',
        `${media.registrations ?? 0} device(s) currently registered.`,
        'inbound',
      );
    }

    // --- Carrier ----------------------------------------------------------
    const carrierConfigured =
      this.config.env.bulkvsUsername !== null && this.config.env.bulkvsApiKey !== null;
    push(
      'carrier',
      'BulkVS account API',
      carrierConfigured ? 'ok' : 'not-configured',
      carrierConfigured
        ? 'Account API credentials are present. CDR reconciliation can run.'
        : 'No account API credentials. Calling still works through the SIP trunk; only carrier CDR reconciliation is off.',
      'none',
    );
    push(
      'carrier.coverage',
      'Destination coverage',
      'ok',
      'US and Canada (NANPA) only. International destinations are refused before a call is placed.',
      'none',
    );
    push(
      'carrier.e911',
      'Emergency calling',
      'not-configured',
      'Emergency calling is not supported and is actively refused. See the notice in the dialer.',
      'none',
    );

    // --- TURN -------------------------------------------------------------
    const turn = this.turn.describe();
    push('turn', 'STUN / TURN', turn.configured ? 'ok' : 'not-configured', turn.detail, 'calling');

    // --- Recording storage ------------------------------------------------
    push(
      'storage',
      'Recording storage (R2)',
      this.storage.enabled ? 'ok' : 'not-configured',
      this.storage.enabled
        ? 'Uploads are enabled; recordings are marked stored only after their size and hash verify.'
        : 'R2 is not configured, so recordings stay in the local spool and are never marked ready.',
      'recording',
    );

    const unmapped = await this.unconfirmedRecordings();
    if (unmapped > 0) {
      push(
        'storage.spool',
        'Unconfirmed recordings',
        'degraded',
        `${unmapped} recording(s) have not been uploaded and verified. Their local files are kept.`,
        'none',
      );
    }

    // --- Data stores ------------------------------------------------------
    const redisOk = await this.redis
      .ping()
      .then(() => true)
      .catch(() => false);
    push(
      'redis',
      'Redis',
      redisOk ? 'ok' : 'degraded',
      redisOk
        ? 'Dedupe accelerator available.'
        : 'Unavailable. Bridge requests are refused while Redis is down, because replay protection fails closed.',
      redisOk ? 'none' : 'calling',
    );

    return this.finish(checks);
  }

  async providerStatus(): Promise<SoftphoneProviderStatusDto> {
    const media = await this.latestMediaServerReport().catch(() => null);
    const turn = this.turn.describe();
    const carrierConfigured =
      this.config.env.bulkvsUsername !== null && this.config.env.bulkvsApiKey !== null;

    return {
      mediaServer: {
        provider: 'FREESWITCH',
        configured: this.config.env.enabled && this.config.env.wssUrl !== null,
        reachable: media?.reachable ?? false,
        version: media?.version ?? null,
        gatewayState: media?.gatewayState ?? null,
        registrations: media?.registrations ?? null,
        activeCalls: media?.activeCalls ?? null,
        detail: this.config.env.enabled
          ? media
            ? 'Reported by the bridge over the Event Socket.'
            : 'Enabled but the bridge has not reported yet.'
          : 'Softphone is disabled on this environment.',
      },
      carrier: {
        provider: 'BULKVS',
        configured: carrierConfigured,
        reachable: media?.gatewayState === 'UP' || media?.gatewayState === 'REGED',
        destinations: 'NANPA (US/Canada)',
        codecs: ['G.711u (PCMU)', 'G.729a'],
        signallingTransport: this.config.env.bulkvsSipTransport.toUpperCase(),
        stirShaken: 'not-configured',
        detail:
          'BulkVS terminates US and Canada traffic only. G.711a and Opus are not documented as supported, so PCMU is offered first to avoid transcoding.',
      },
      turn: {
        configured: turn.configured,
        reachable: media?.turnReachable ?? false,
        urls: turn.urls,
        detail: turn.detail,
      },
      emergency: {
        supported: false,
        detail:
          'Emergency calling is not available. This line reaches US and Canada business numbers only, has no registered dispatchable location, and has no compliant emergency route.',
      },
    };
  }

  // -------------------------------------------------------------------------

  private finish(checks: SoftphoneDiagnosticCheckDto[]): SoftphoneDiagnosticsDto {
    const callingGates = checks.filter((check) => check.gates === 'calling');
    const inboundGates = checks.filter((check) => check.gates === 'inbound');
    return {
      module: this.config.env.enabled ? 'ok' : 'disabled',
      callingOperational: callingGates.length > 0 && callingGates.every((c) => c.state === 'ok'),
      inboundOperational: inboundGates.length > 0 && inboundGates.every((c) => c.state === 'ok'),
      checks,
      config: this.config.describeConfig().map((entry) => ({
        name: entry.name,
        configured: entry.configured,
        shape: entry.shape,
        note: entry.note,
      })),
      generatedAt: new Date().toISOString(),
    };
  }

  /**
   * The bridge's own health snapshot. Stored as an event row so no new table is
   * needed and the history is auditable, and read back as the newest one.
   */
  private async latestMediaServerReport(): Promise<{
    reachable: boolean;
    version: string | null;
    gatewayState: string | null;
    registrations: number | null;
    activeCalls: number | null;
    turnReachable: boolean | null;
  } | null> {
    const row = await this.prisma.softphoneCallEvent.findFirst({
      where: { eventType: 'BRIDGE_STATUS' },
      orderBy: { receivedAt: 'desc' },
      select: { payload: true, receivedAt: true },
    });
    if (!row) return null;
    // A report older than five minutes is stale: report nothing rather than a
    // comfortable old answer.
    if (Date.now() - row.receivedAt.getTime() > 5 * 60 * 1000) return null;
    const payload = row.payload as Record<string, unknown> | null;
    if (!payload) return null;
    return {
      reachable: payload.reachable === true,
      version: typeof payload.version === 'string' ? payload.version : null,
      gatewayState: typeof payload.gatewayState === 'string' ? payload.gatewayState : null,
      registrations: typeof payload.registrations === 'number' ? payload.registrations : null,
      activeCalls: typeof payload.activeCalls === 'number' ? payload.activeCalls : null,
      turnReachable: typeof payload.turnReachable === 'boolean' ? payload.turnReachable : null,
    };
  }

  /**
   * The switch's own health snapshot for the provider portals.
   *
   * Additive: `report()` and `providerStatus()` keep their existing meanings and
   * still read `latestMediaServerReport()`. This method exposes the same snapshot
   * plus the per-gateway map the bridge reports, which is what lets a VoIP.ms page
   * ask about `voipms_gateway` specifically instead of inferring it from a single
   * BulkVS-shaped field.
   */
  async switchState(): Promise<{
    reachable: boolean;
    version: string | null;
    gatewayState: string | null;
    gateways: Record<string, string>;
    registrations: number | null;
    activeCalls: number | null;
    observedAt: string;
  } | null> {
    const row = await this.prisma.softphoneCallEvent.findFirst({
      where: { eventType: 'BRIDGE_STATUS' },
      orderBy: { receivedAt: 'desc' },
      select: { payload: true, receivedAt: true },
    });
    if (!row) return null;
    if (Date.now() - row.receivedAt.getTime() > 5 * 60 * 1000) return null;
    const payload = row.payload as Record<string, unknown> | null;
    if (!payload) return null;
    const gateways: Record<string, string> = {};
    const reported = payload.gateways;
    if (reported && typeof reported === 'object' && !Array.isArray(reported)) {
      for (const [name, state] of Object.entries(reported as Record<string, unknown>)) {
        if (typeof state === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(name)) {
          gateways[name] = state.slice(0, 64);
        }
      }
    }
    return {
      reachable: payload.reachable === true,
      version: typeof payload.version === 'string' ? payload.version : null,
      gatewayState: typeof payload.gatewayState === 'string' ? payload.gatewayState : null,
      gateways,
      registrations: typeof payload.registrations === 'number' ? payload.registrations : null,
      activeCalls: typeof payload.activeCalls === 'number' ? payload.activeCalls : null,
      observedAt: row.receivedAt.toISOString(),
    };
  }

  private async unconfirmedRecordings(): Promise<number> {
    return this.prisma.softphoneRecording
      .count({ where: { storedAt: null, status: { in: ['COMPLETED', 'IN_PROGRESS'] } } })
      .catch(() => 0);
  }
}
