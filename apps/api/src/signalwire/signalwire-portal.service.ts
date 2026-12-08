import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { SignalwireCallerId, SignalwireSettings } from '@prisma/client';
import {
  SIGNALWIRE_POLICY_SUMMARY,
  signalwireDestinationE164,
  type SignalwireBlockedNumberDto,
  type SignalwireBootstrapDto,
  type SignalwireCallerIdDto,
  type SignalwireCheckDto,
  type SignalwireComponentDto,
  type SignalwireContactDto,
  type SignalwireDiagnosticsDto,
  type SignalwireRecordingDto,
  type SignalwireSettingsDto,
} from '@pstn-twilio/shared';
import { parsePhoneNumberFromString } from 'libphonenumber-js/max';

import { PrismaService } from '../prisma/prisma.service';
import { RedisService } from '../redis/redis.service';

import { SignalwireAuditService } from './signalwire-audit.service';
import { toSignalwireCallDto } from './signalwire-calls.service';
import { SignalwireDevicesService } from './signalwire-devices.service';
import type { SignalwirePrincipal } from './signalwire-identity.service';
import { SignalwireStatusService } from './signalwire-status.service';
import { SignalwireConfig } from './signalwire.config';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** How long a switch-side observation stays meaningful before it is shown as stale. */
const STALE_AFTER_MS: Record<string, number> = {
  agent: 3 * 60_000,
  gateway: 3 * 60_000,
  profile: 3 * 60_000,
};

export function toSignalwireCallerIdDto(row: SignalwireCallerId): SignalwireCallerIdDto {
  return {
    id: row.id,
    e164: row.e164,
    label: row.label,
    kind: row.kind,
    // What SignalWire documents for each kind, not a measured attestation.
    documentedAttestation:
      row.kind === 'VERIFIED' ? 'B' : row.kind === 'PURCHASED' ? 'C' : 'unknown',
    active: row.active,
    gatewayConfigured: Boolean(row.gatewayName),
  };
}

function toSettingsDto(row: SignalwireSettings | null): SignalwireSettingsDto {
  return {
    doNotDisturb: row?.doNotDisturb ?? false,
    ringSeconds: row?.ringSeconds ?? 25,
    defaultCallerIdId: row?.defaultCallerIdId ?? null,
    recordingEnabled: false,
    voicemailEnabled: false,
  };
}

/** A NANPA or international number typed by a person, as E.164. Lists accept any valid number. */
export function signalwireListNumber(input: string): string {
  const nanpa = signalwireDestinationE164(input);
  if (nanpa) return nanpa;
  const parsed = parsePhoneNumberFromString(input.trim(), 'US');
  if (!parsed || !parsed.isValid()) throw new BadRequestException('Enter a valid phone number.');
  return parsed.number;
}

/**
 * Everything the portal reads that is not a live call: bootstrap, settings, contacts,
 * blocked numbers, recordings (none until approved), and the honest diagnostics report.
 */
@Injectable()
export class SignalwirePortalService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(RedisService) private readonly redis: RedisService,
    @Inject(SignalwireConfig) private readonly config: SignalwireConfig,
    @Inject(SignalwireDevicesService) private readonly devices: SignalwireDevicesService,
    @Inject(SignalwireStatusService) private readonly status: SignalwireStatusService,
    @Inject(SignalwireAuditService) private readonly audit: SignalwireAuditService,
  ) {}

  async callerIdsFor(userId: string): Promise<SignalwireCallerId[]> {
    return this.prisma.signalwireCallerId.findMany({
      where: { userId, active: true },
      orderBy: { createdAt: 'asc' },
    });
  }

  async bootstrap(user: SignalwirePrincipal): Promise<SignalwireBootstrapDto> {
    const env = this.config.env;
    const [settings, callerIds, devices] = await Promise.all([
      this.prisma.signalwireSettings.findUnique({ where: { userId: user.id } }),
      this.callerIdsFor(user.id),
      this.devices.list(user.id),
    ]);
    const usableCallerIds = callerIds.filter((c) => c.gatewayName && c.verifiedAt);
    const blockers: string[] = [];
    if (!env.enabled)
      blockers.push(
        'The SignalWire platform is switched off on the server (SIGNALWIRE_PLATFORM_ENABLED).',
      );
    if (!this.config.sipConfigured) {
      blockers.push(
        'The SignalWire call server is not configured (WSS URL, SIP domain and switch secret are required).',
      );
    }
    if (env.enabled && !this.config.turnConfigured) {
      blockers.push(
        'No TURN relay is configured; calls from restrictive networks may have no audio.',
      );
    }
    if (usableCallerIds.length === 0) {
      blockers.push(
        'No SignalWire caller ID with a carrier gateway is assigned to this account, so outbound PSTN calls are refused.',
      );
    }
    const canRegister = env.enabled && this.config.sipConfigured;
    return {
      provider: 'SIGNALWIRE',
      user: { id: user.id, email: user.email, role: user.role },
      platform: {
        enabled: env.enabled,
        sipConfigured: this.config.sipConfigured,
        carrierConfigured: usableCallerIds.length > 0,
        inboundAvailable: false,
        recordingAvailable: false,
        wssUrl: env.wssUrl,
        sipDomain: env.sipDomain,
      },
      settings: toSettingsDto(settings),
      callerIds: callerIds.map(toSignalwireCallerIdDto),
      devices,
      limits: {
        maxCallSeconds: env.maxCallSeconds,
        maxConcurrentCalls: env.maxConcurrentCallsPerUser,
        dailyCallLimit: env.dailyCallLimit,
        intentTtlSeconds: env.intentTtlSeconds,
      },
      policy: {
        destinations: SIGNALWIRE_POLICY_SUMMARY.destinations,
        emergency: SIGNALWIRE_POLICY_SUMMARY.emergency,
        international: SIGNALWIRE_POLICY_SUMMARY.international,
      },
      readiness: { canRegister, canCallPstn: canRegister && usableCallerIds.length > 0, blockers },
    };
  }

  // -------------------------------------------------------------------------
  // Settings
  // -------------------------------------------------------------------------

  async settings(userId: string): Promise<SignalwireSettingsDto> {
    return toSettingsDto(await this.prisma.signalwireSettings.findUnique({ where: { userId } }));
  }

  async updateSettings(
    user: SignalwirePrincipal,
    input: {
      doNotDisturb?: boolean;
      ringSeconds?: number;
      defaultCallerIdId?: string | null;
      recordingEnabled?: boolean;
      voicemailEnabled?: boolean;
    },
  ): Promise<SignalwireSettingsDto> {
    if (input.recordingEnabled === true) {
      throw new ConflictException(
        'Call recording is not available on the SignalWire platform until a consent policy is approved.',
      );
    }
    if (input.voicemailEnabled === true) {
      throw new ConflictException(
        'Voicemail needs an inbound SignalWire number, which has not been approved yet.',
      );
    }
    if (input.defaultCallerIdId) {
      const owned = await this.prisma.signalwireCallerId.findFirst({
        where: { id: input.defaultCallerIdId, userId: user.id, active: true },
      });
      if (!owned) throw new NotFoundException('Unknown caller ID.');
    }
    const data = {
      doNotDisturb: input.doNotDisturb,
      ringSeconds: input.ringSeconds,
      defaultCallerIdId:
        input.defaultCallerIdId === undefined ? undefined : input.defaultCallerIdId,
    };
    const row = await this.prisma.signalwireSettings.upsert({
      where: { userId: user.id },
      create: { userId: user.id, ...data },
      update: data,
    });
    await this.audit.log({
      userId: user.id,
      action: 'signalwire.settings_updated',
      metadata: { fields: Object.keys(input) },
    });
    return toSettingsDto(row);
  }

  // -------------------------------------------------------------------------
  // Contacts
  // -------------------------------------------------------------------------

  async contacts(userId: string, q?: string): Promise<SignalwireContactDto[]> {
    const term = (q ?? '').trim().slice(0, 60);
    const digits = term.replace(/\D/g, '');
    const rows = await this.prisma.signalwireContact.findMany({
      where: {
        userId,
        ...(term
          ? {
              OR: [
                { name: { contains: term, mode: 'insensitive' as const } },
                ...(digits ? [{ e164: { contains: digits } }] : []),
              ],
            }
          : {}),
      },
      orderBy: { name: 'asc' },
      take: 500,
    });
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      e164: row.e164,
      notes: row.notes,
      createdAt: row.createdAt.toISOString(),
    }));
  }

  async createContact(
    user: SignalwirePrincipal,
    input: { name: string; number: string; notes?: string },
  ): Promise<SignalwireContactDto> {
    const e164 = signalwireListNumber(input.number);
    const existing = await this.prisma.signalwireContact.findUnique({
      where: { userId_e164: { userId: user.id, e164 } },
    });
    if (existing) throw new ConflictException('A contact with this number already exists.');
    const row = await this.prisma.signalwireContact.create({
      data: { userId: user.id, name: input.name.trim(), e164, notes: input.notes?.trim() || null },
    });
    return {
      id: row.id,
      name: row.name,
      e164: row.e164,
      notes: row.notes,
      createdAt: row.createdAt.toISOString(),
    };
  }

  async updateContact(
    user: SignalwirePrincipal,
    id: string,
    input: { name: string; number: string; notes?: string },
  ): Promise<SignalwireContactDto> {
    const row = await this.ownedContact(user.id, id);
    const e164 = signalwireListNumber(input.number);
    if (e164 !== row.e164) {
      const clash = await this.prisma.signalwireContact.findUnique({
        where: { userId_e164: { userId: user.id, e164 } },
      });
      if (clash) throw new ConflictException('A contact with this number already exists.');
    }
    const updated = await this.prisma.signalwireContact.update({
      where: { id: row.id },
      data: { name: input.name.trim(), e164, notes: input.notes?.trim() || null },
    });
    return {
      id: updated.id,
      name: updated.name,
      e164: updated.e164,
      notes: updated.notes,
      createdAt: updated.createdAt.toISOString(),
    };
  }

  async deleteContact(user: SignalwirePrincipal, id: string): Promise<{ deleted: true }> {
    const row = await this.ownedContact(user.id, id);
    await this.prisma.signalwireContact.delete({ where: { id: row.id } });
    return { deleted: true };
  }

  private async ownedContact(userId: string, id: string) {
    if (!UUID.test(id)) throw new NotFoundException('Unknown contact.');
    const row = await this.prisma.signalwireContact.findUnique({ where: { id } });
    if (!row || row.userId !== userId) throw new NotFoundException('Unknown contact.');
    return row;
  }

  // -------------------------------------------------------------------------
  // Blocked numbers (inbound) — stored now, enforced once an inbound DID exists.
  // -------------------------------------------------------------------------

  async blocked(userId: string): Promise<SignalwireBlockedNumberDto[]> {
    const rows = await this.prisma.signalwireBlockedNumber.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      take: 500,
    });
    return rows.map((row) => ({ e164: row.e164, createdAt: row.createdAt.toISOString() }));
  }

  async block(user: SignalwirePrincipal, number: string): Promise<SignalwireBlockedNumberDto> {
    const e164 = signalwireListNumber(number);
    const row = await this.prisma.signalwireBlockedNumber.upsert({
      where: { userId_e164: { userId: user.id, e164 } },
      create: { userId: user.id, e164 },
      update: {},
    });
    return { e164: row.e164, createdAt: row.createdAt.toISOString() };
  }

  async unblock(user: SignalwirePrincipal, number: string): Promise<{ deleted: boolean }> {
    const e164 = signalwireListNumber(number);
    const result = await this.prisma.signalwireBlockedNumber.deleteMany({
      where: { userId: user.id, e164 },
    });
    return { deleted: result.count > 0 };
  }

  // -------------------------------------------------------------------------
  // Recordings — none exist until recording is approved; listed honestly.
  // -------------------------------------------------------------------------

  async recordings(userId: string): Promise<SignalwireRecordingDto[]> {
    const rows = await this.prisma.signalwireRecording.findMany({
      where: { userId, deletedAt: null },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
    return rows.map((row) => ({
      id: row.id,
      callId: row.callId,
      status: row.status,
      durationSeconds: row.durationSeconds,
      contentType: row.contentType,
      sizeBytes: row.sizeBytes,
      createdAt: row.createdAt.toISOString(),
      storedAt: row.storedAt?.toISOString() ?? null,
      deleteAfter: row.deleteAfter?.toISOString() ?? null,
    }));
  }

  // -------------------------------------------------------------------------
  // Diagnostics
  // -------------------------------------------------------------------------

  async diagnostics(user: SignalwirePrincipal): Promise<SignalwireDiagnosticsDto> {
    const now = new Date();
    const checks: SignalwireCheckDto[] = [];
    const at = now.toISOString();

    checks.push({
      name: 'Platform switch',
      state: this.config.env.enabled ? 'pass' : 'not_configured',
      detail: this.config.env.enabled
        ? 'SIGNALWIRE_PLATFORM_ENABLED=true on this API.'
        : 'The platform is off: every call path refuses.',
      observedAt: at,
    });

    try {
      await this.prisma.$queryRaw`SELECT 1`;
      checks.push({
        name: 'Database',
        state: 'pass',
        detail: 'The SignalWire API reached Postgres just now.',
        observedAt: at,
      });
    } catch {
      checks.push({
        name: 'Database',
        state: 'fail',
        detail: 'The SignalWire API could not reach Postgres.',
        observedAt: at,
      });
    }

    try {
      await this.redis.ping();
      checks.push({
        name: 'Redis',
        state: 'pass',
        detail: 'Ping answered just now (used only as a cache and lock).',
        observedAt: at,
      });
    } catch {
      checks.push({
        name: 'Redis',
        state: 'warn',
        detail: 'Ping failed. Calls still work; idempotency falls back to Postgres.',
        observedAt: at,
      });
    }

    checks.push({
      name: 'Call server settings',
      state: this.config.sipConfigured ? 'warn' : 'not_configured',
      detail: this.config.sipConfigured
        ? 'WSS URL, SIP domain and switch secret are set. That is configuration, not proof: the registration test below is the proof.'
        : 'WSS URL, SIP domain or switch secret is missing.',
      observedAt: at,
    });

    const devices = await this.prisma.signalwireDevice.findMany({
      where: { userId: user.id, revokedAt: null },
      orderBy: { lastRegisteredAt: { sort: 'desc', nulls: 'last' } },
      take: 1,
    });
    const lastRegistered = devices[0]?.lastRegisteredAt ?? null;
    checks.push({
      name: 'Browser registration',
      state: lastRegistered
        ? now.getTime() - lastRegistered.getTime() < 10 * 60_000
          ? 'pass'
          : 'warn'
        : 'unknown',
      detail: lastRegistered
        ? `A device of yours last reported a successful REGISTER at ${lastRegistered.toISOString()}.`
        : 'No device of yours has ever registered with the SignalWire call server.',
      observedAt: lastRegistered?.toISOString() ?? null,
    });

    const lastEcho = await this.prisma.signalwireCall.findFirst({
      where: { userId: user.id, destinationE164: null, direction: 'OUTBOUND' },
      orderBy: { createdAt: 'desc' },
    });
    checks.push({
      name: 'Echo test (browser ↔ call server media)',
      state: !lastEcho ? 'unknown' : lastEcho.answeredAt ? 'pass' : 'fail',
      detail: !lastEcho
        ? 'Never run. Run the echo test in Diagnostics: it proves audio both ways without a carrier.'
        : lastEcho.answeredAt
          ? `Last echo test was answered at ${lastEcho.answeredAt.toISOString()}. Listen for your own voice to confirm audio both ways.`
          : `Last echo test was not answered (${lastEcho.status}).`,
      observedAt: lastEcho?.createdAt.toISOString() ?? null,
    });

    const callerIds = await this.callerIdsFor(user.id);
    const usable = callerIds.filter((c) => c.gatewayName && c.verifiedAt);
    checks.push({
      name: 'Caller ID',
      state: usable.length > 0 ? 'warn' : 'not_configured',
      detail:
        usable.length > 0
          ? `${usable.length} caller ID(s) mapped to a gateway and confirmed with SignalWire. A completed PSTN call is the proof that the carrier accepts it.`
          : 'No caller ID is mapped to a SignalWire gateway for this account.',
      observedAt: at,
    });

    const lastPstn = await this.prisma.signalwireCall.findFirst({
      where: { userId: user.id, destinationE164: { not: null } },
      orderBy: { createdAt: 'desc' },
    });
    checks.push({
      name: 'PSTN call through SignalWire',
      state: !lastPstn ? 'unknown' : lastPstn.answeredAt ? 'pass' : 'warn',
      detail: !lastPstn
        ? 'No PSTN call has been placed on this platform.'
        : lastPstn.answeredAt
          ? `Last call was answered at ${lastPstn.answeredAt.toISOString()}.`
          : `Last call ended without an answer (${lastPstn.status}${lastPstn.sipResponseCode ? `, SIP ${lastPstn.sipResponseCode}` : ''}).`,
      observedAt: lastPstn?.createdAt.toISOString() ?? null,
    });

    const components = this.withStaleness(await this.status.list(), now);
    const failures = await this.prisma.signalwireCall.findMany({
      where: { userId: user.id, status: { in: ['FAILED', 'REJECTED'] } },
      orderBy: { createdAt: 'desc' },
      take: 10,
    });
    return {
      generatedAt: at,
      provider: 'SIGNALWIRE',
      checks,
      components,
      config: this.config.describe(),
      recentFailures: failures.map(toSignalwireCallDto),
    };
  }

  private withStaleness(components: SignalwireComponentDto[], now: Date): SignalwireComponentDto[] {
    return components.map((component) => {
      const family = component.component.split(':')[0];
      const limit = STALE_AFTER_MS[family];
      if (!limit || !component.observedAt) return component;
      const age = now.getTime() - new Date(component.observedAt).getTime();
      if (age <= limit) return component;
      return {
        ...component,
        state: 'unknown',
        detail: `Stale: last report ${Math.round(age / 60_000)} min ago (${component.detail ?? 'no detail'}).`,
      };
    });
  }
}
