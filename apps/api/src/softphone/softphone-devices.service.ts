import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import type { Prisma, SoftphoneCredential } from '@prisma/client';
import type {
  SoftphoneBootstrapDto,
  SoftphoneDeviceDto,
  SoftphoneLinkState,
  SoftphoneRegistrationDto,
  SoftphoneSettingsDto,
} from '@pstn-twilio/shared';
import { SOFTPHONE_LINK_STATES } from '@pstn-twilio/shared';

import { PrismaService } from '../prisma/prisma.service';

import { SoftphoneCredentialCrypto } from './softphone-credentials';
import { SoftphoneTurnService } from './softphone-turn.service';
import { SoftphoneConfig } from './softphone.config';

/**
 * Device identity and SIP credential lifecycle.
 *
 * The design constraint: a browser must hold a working SIP credential to place a
 * call, so the credential cannot be eliminated — only bounded. See
 * `docs/softphone/01-ARCHITECTURE.md` AD-7.
 */

export const EMERGENCY_NOTICE =
  'Emergency calling is not available on this line. It can only reach US and Canada numbers. ' +
  'Use a mobile phone or a landline to reach 911, 112 or your local emergency number.';

const MAX_DEVICE_NAME = 80;
const MAX_PLATFORM = 40;

@Injectable()
export class SoftphoneDevicesService {
  private readonly logger = new Logger(SoftphoneDevicesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: SoftphoneConfig,
    private readonly crypto: SoftphoneCredentialCrypto,
    private readonly turn: SoftphoneTurnService,
  ) {}

  // -------------------------------------------------------------------------
  // Settings
  // -------------------------------------------------------------------------

  async getSettings(userId: string): Promise<SoftphoneSettingsDto> {
    const existing = await this.prisma.softphoneSettings.findUnique({ where: { userId } });
    const row =
      existing ??
      (await this.prisma.softphoneSettings.create({
        data: { userId, maxDailyMinutes: this.config.env.dailyMinutesDefault },
      }));
    return toSettingsDto(row);
  }

  async updateSettings(
    userId: string,
    patch: Partial<
      Pick<
        SoftphoneSettingsDto,
        'doNotDisturb' | 'doNotDisturbUntil' | 'voicemailEnabled' | 'ringSeconds'
      >
    >,
  ): Promise<SoftphoneSettingsDto> {
    await this.getSettings(userId);
    const data: Prisma.SoftphoneSettingsUpdateInput = {};
    if (patch.doNotDisturb !== undefined) data.doNotDisturb = patch.doNotDisturb;
    if (patch.doNotDisturbUntil !== undefined) {
      data.doNotDisturbUntil = patch.doNotDisturbUntil ? new Date(patch.doNotDisturbUntil) : null;
    }
    if (patch.voicemailEnabled !== undefined) data.voicemailEnabled = patch.voicemailEnabled;
    if (patch.ringSeconds !== undefined) {
      data.ringSeconds = Math.min(Math.max(Math.floor(patch.ringSeconds), 5), 60);
    }
    const row = await this.prisma.softphoneSettings.update({ where: { userId }, data });
    return toSettingsDto(row);
  }

  // -------------------------------------------------------------------------
  // Devices
  // -------------------------------------------------------------------------

  async listDevices(userId: string): Promise<SoftphoneDeviceDto[]> {
    const devices = await this.prisma.softphoneDevice.findMany({
      where: { userId, revokedAt: null },
      orderBy: { lastSeenAt: 'desc' },
      include: {
        credentials: {
          where: { revokedAt: null, expiresAt: { gt: new Date() } },
          orderBy: { createdAt: 'desc' },
          take: 1,
        },
      },
    });

    return devices.map((device) => ({
      id: device.id,
      name: device.name,
      platform: device.platform,
      linkState: asLinkState(device.linkState),
      lastSeenAt: device.lastSeenAt.toISOString(),
      lastRegisteredAt: device.lastRegisteredAt?.toISOString() ?? null,
      revokedAt: device.revokedAt?.toISOString() ?? null,
      credentialExpiresAt: device.credentials[0]?.expiresAt.toISOString() ?? null,
    }));
  }

  /**
   * Enrols (or re-enrols) a browser. Idempotent on the client-generated device id,
   * because a page reload must not create a second device — and, more importantly,
   * must not create a second credential that outlives the first.
   */
  async enrollDevice(
    userId: string,
    input: { id: string; name?: string; platform?: string; userAgent?: string },
  ): Promise<SoftphoneDeviceDto> {
    const id = sanitizeId(input.id);
    if (!id) throw new BadRequestException('A device id is required.');

    const settings = await this.prisma.softphoneSettings.findUnique({ where: { userId } });

    const existing = await this.prisma.softphoneDevice.findUnique({ where: { id } });
    if (existing && existing.userId !== userId) {
      // A device id is client-generated, so a collision would otherwise let one
      // account adopt another account's device.
      throw new ForbiddenException('This device id belongs to another account.');
    }

    if (!existing) {
      const active = await this.prisma.softphoneDevice.count({
        where: { userId, revokedAt: null },
      });
      const limit = settings?.deviceLimit ?? 8;
      if (active >= limit) {
        throw new BadRequestException(
          `This account already has ${active} devices, which is the limit. Remove one in Settings → Devices.`,
        );
      }
    }

    const device = await this.prisma.softphoneDevice.upsert({
      where: { id },
      create: {
        id,
        userId,
        name: truncate(input.name, MAX_DEVICE_NAME) ?? 'Browser',
        platform: truncate(input.platform, MAX_PLATFORM) ?? null,
        userAgent: truncate(input.userAgent, 400) ?? null,
      },
      update: {
        name: truncate(input.name, MAX_DEVICE_NAME) ?? existing?.name ?? 'Browser',
        platform: truncate(input.platform, MAX_PLATFORM) ?? existing?.platform ?? null,
        userAgent: truncate(input.userAgent, 400) ?? existing?.userAgent ?? null,
        lastSeenAt: new Date(),
        revokedAt: null,
      },
    });

    return {
      id: device.id,
      name: device.name,
      platform: device.platform,
      linkState: asLinkState(device.linkState),
      lastSeenAt: device.lastSeenAt.toISOString(),
      lastRegisteredAt: device.lastRegisteredAt?.toISOString() ?? null,
      revokedAt: device.revokedAt?.toISOString() ?? null,
      credentialExpiresAt: null,
    };
  }

  /**
   * Mints a fresh SIP credential and revokes the device's previous one.
   *
   * The plaintext is returned exactly once and never persisted. Rotation is atomic:
   * the old credential is revoked in the same transaction that inserts the new one,
   * so there is never a window with two live credentials for one device.
   */
  async issueCredential(userId: string, deviceId: string): Promise<SoftphoneRegistrationDto> {
    if (!this.config.registrationReady) {
      throw new BadRequestException(
        'The softphone server is not configured on this environment (SOFTPHONE_ENABLED / SOFTPHONE_WSS_URL).',
      );
    }

    const device = await this.prisma.softphoneDevice.findUnique({ where: { id: deviceId } });
    if (!device || device.userId !== userId || device.revokedAt) {
      throw new NotFoundException('Device not found.');
    }

    const username = this.crypto.mintUsername();
    const password = this.crypto.mintPassword();
    const realm = this.config.env.sipRealm;
    const a1Hash = this.crypto.a1Hash(username, realm, password);
    const expiresAt = new Date(Date.now() + this.crypto.ttlSeconds * 1000);

    const previous = await this.prisma.softphoneCredential.findFirst({
      where: { deviceId, revokedAt: null },
      orderBy: { createdAt: 'desc' },
      select: { id: true },
    });

    await this.prisma.$transaction([
      this.prisma.softphoneCredential.updateMany({
        where: { deviceId, revokedAt: null },
        data: { revokedAt: new Date() },
      }),
      this.prisma.softphoneCredential.create({
        data: {
          deviceId,
          userId,
          username,
          a1Hash,
          realm,
          expiresAt,
          rotatedFromId: previous?.id ?? null,
        },
      }),
      this.prisma.softphoneDevice.update({
        where: { id: deviceId },
        data: { lastSeenAt: new Date() },
      }),
    ]);

    this.logger.log(
      `Issued SIP credential for device ${deviceId} (expires ${expiresAt.toISOString()})`,
    );

    const iceServers = this.turn.iceServersFor(deviceId);

    return {
      deviceId,
      username,
      password,
      realm: this.config.env.sipRealm,
      wssUrl: this.config.env.wssUrl!,
      expiresAt: expiresAt.toISOString(),
      codecPreferences: this.config.env.codecPreferences,
      iceServers,
      iceCredentialTtlSeconds: this.config.env.turnTtlSeconds,
      registrationExpirySeconds: this.config.env.registrationExpirySeconds,
      keepaliveSeconds: this.config.env.keepaliveSeconds,
    };
  }

  async revokeDevice(userId: string, deviceId: string): Promise<{ revoked: true }> {
    const device = await this.prisma.softphoneDevice.findUnique({ where: { id: deviceId } });
    if (!device || device.userId !== userId) throw new NotFoundException('Device not found.');

    const now = new Date();
    await this.prisma.$transaction([
      this.prisma.softphoneCredential.updateMany({
        where: { deviceId, revokedAt: null },
        data: { revokedAt: now },
      }),
      this.prisma.softphoneDevice.update({
        where: { id: deviceId },
        data: { revokedAt: now, linkState: 'disabled' },
      }),
    ]);
    return { revoked: true };
  }

  /**
   * A device's periodic check-in. Deliberately does not mint a credential: a
   * check-in from a closed tab must not extend a credential's life.
   */
  async touchDevice(
    userId: string,
    deviceId: string,
    input: { linkState?: SoftphoneLinkState; name?: string },
  ): Promise<{ ok: true }> {
    const device = await this.prisma.softphoneDevice.findUnique({ where: { id: deviceId } });
    if (!device || device.userId !== userId || device.revokedAt) {
      throw new NotFoundException('Device not found.');
    }
    const linkState = asLinkState(input.linkState) ?? device.linkState;
    await this.prisma.softphoneDevice.update({
      where: { id: deviceId },
      data: {
        lastSeenAt: new Date(),
        linkState,
        ...(linkState === 'registered' ? { lastRegisteredAt: new Date() } : {}),
        ...(input.name ? { name: truncate(input.name, MAX_DEVICE_NAME) ?? device.name } : {}),
      },
    });
    return { ok: true };
  }

  // -------------------------------------------------------------------------
  // Bootstrap
  // -------------------------------------------------------------------------

  async bootstrap(userId: string): Promise<SoftphoneBootstrapDto> {
    const [settings, devices, numbers, user] = await Promise.all([
      this.getSettings(userId),
      this.listDevices(userId),
      this.prisma.softphoneNumber.findMany({
        where: { userId, active: true },
        orderBy: { phoneNumberE164: 'asc' },
      }),
      this.prisma.user.findUnique({ where: { id: userId }, select: { softphoneAccess: true } }),
    ]);

    // What stops this device from registering at all. Registration (and an echo test)
    // needs no phone number and no bridge; only placing a call does.
    const registrationBlockedBy: string[] = [];
    if (!this.config.env.enabled)
      registrationBlockedBy.push('SOFTPHONE_ENABLED is off on the server.');
    if (!this.config.env.wssUrl)
      registrationBlockedBy.push(
        'SOFTPHONE_WSS_URL is not set, so browsers cannot reach the SIP server.',
      );
    if (!user?.softphoneAccess)
      registrationBlockedBy.push('This account does not have softphone access.');

    const blockedBy = [...registrationBlockedBy];
    if (!this.config.bridgeReady)
      blockedBy.push('SOFTPHONE_BRIDGE_SECRET is not set, so call events cannot be received.');
    if (numbers.length === 0) blockedBy.push('No phone number is owned by this account yet.');

    return {
      ready: blockedBy.length === 0,
      registrationReady: registrationBlockedBy.length === 0,
      blockedBy,
      settings,
      numbers: numbers.map((number) => ({
        id: number.id,
        provider: 'BULKVS' as const,
        phoneNumberE164: number.phoneNumberE164,
        friendlyName: number.friendlyName,
        countryCode: number.countryCode,
        capabilitiesVoice: number.capabilitiesVoice,
        capabilitiesSms: number.capabilitiesSms,
        e911Enabled: number.e911Enabled,
        stirShakenEnabled: number.stirShakenEnabled,
        recordingPolicy: asRecordingPolicy(number.recordingPolicy),
        inboundEnabled: number.inboundEnabled,
        outboundEnabled: number.outboundEnabled,
        active: number.active,
      })),
      devices,
      // Credentials are minted by an explicit call, never as part of bootstrap, so
      // that loading the page cannot mint a credential a user did not ask for.
      registration: null,
      emergencyNotice: EMERGENCY_NOTICE,
      dialingScope: 'nanpa',
      providerLabel: 'FreeSWITCH + BulkVS',
    };
  }

  // -------------------------------------------------------------------------
  // FreeSWITCH directory lookups (mod_xml_curl)
  // -------------------------------------------------------------------------

  /**
   * Resolves a SIP username to the record FreeSWITCH needs, or null.
   *
   * Only unexpired, unrevoked credentials resolve — expiry is enforced here *as
   * well as* by FreeSWITCH's own digest check, so a credential dies at its TTL even
   * if the derivation state is stale in the media server.
   */
  async findDirectoryUser(username: string): Promise<{
    username: string;
    a1Hash: string;
    domain: string;
  } | null> {
    const credential = await this.prisma.softphoneCredential.findUnique({
      where: { username },
      include: { device: { select: { revokedAt: true, userId: true } } },
    });
    if (!credential) return null;
    if (credential.revokedAt) return null;
    if (credential.expiresAt.getTime() <= Date.now()) return null;
    if (credential.device.revokedAt) return null;

    const user = await this.prisma.user.findUnique({
      where: { id: credential.device.userId },
      select: { softphoneAccess: true, disabledAt: true },
    });
    if (!user?.softphoneAccess || user.disabledAt) return null;

    return {
      // The digest A1 value, which is what mod_xml_curl's <param name="a1-hash">
      // expects. The cleartext is not recoverable from it.
      a1Hash: credential.a1Hash,
      username: credential.username,
      domain: this.config.env.sipDomain,
    };
  }

  async recordCredentialUse(username: string): Promise<void> {
    await this.prisma.softphoneCredential
      .updateMany({
        where: { username, lastUsedAt: null },
        data: { lastUsedAt: new Date() },
      })
      .catch(() => undefined);
  }

  async findLiveCredential(username: string): Promise<SoftphoneCredential | null> {
    return this.prisma.softphoneCredential.findFirst({
      where: { username, revokedAt: null, expiresAt: { gt: new Date() } },
    });
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function truncate(value: string | undefined, max: number): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, max);
}

function sanitizeId(id: string | undefined): string | null {
  const trimmed = id?.trim();
  if (!trimmed) return null;
  // A device id is a client-generated opaque string. Constrain it so it cannot
  // carry a path separator, a quote or a control character into any consumer.
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(trimmed)) return null;
  return trimmed;
}

function asLinkState(value: string | null | undefined): SoftphoneLinkState | null {
  if (!value) return null;
  return (SOFTPHONE_LINK_STATES as readonly string[]).includes(value)
    ? (value as SoftphoneLinkState)
    : null;
}

function asRecordingPolicy(value: string): 'off' | 'inbound' | 'outbound' | 'both' {
  return value === 'inbound' || value === 'outbound' || value === 'both' ? value : 'off';
}

function toSettingsDto(row: {
  enabled: boolean;
  ringSeconds: number;
  doNotDisturb: boolean;
  doNotDisturbUntil: Date | null;
  voicemailEnabled: boolean;
  voicemailMaxSeconds: number;
  maxConcurrentCalls: number;
  maxCallMinutes: number;
  maxDailyMinutes: number;
  deviceLimit: number;
  recordingEnabled: boolean;
}): SoftphoneSettingsDto {
  return {
    enabled: row.enabled,
    ringSeconds: row.ringSeconds,
    doNotDisturb: row.doNotDisturb,
    doNotDisturbUntil: row.doNotDisturbUntil?.toISOString() ?? null,
    voicemailEnabled: row.voicemailEnabled,
    voicemailMaxSeconds: row.voicemailMaxSeconds,
    maxConcurrentCalls: row.maxConcurrentCalls,
    maxCallMinutes: row.maxCallMinutes,
    maxDailyMinutes: row.maxDailyMinutes,
    deviceLimit: row.deviceLimit,
    recordingEnabled: row.recordingEnabled,
  };
}
