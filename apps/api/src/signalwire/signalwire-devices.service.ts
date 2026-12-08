import {
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { SignalwireDevice } from '@prisma/client';
import type {
  SignalwireCredentialDto,
  SignalwireDeviceConfigDto,
  SignalwireDeviceDto,
} from '@pstn-twilio/shared';

import { PrismaService } from '../prisma/prisma.service';

import { SignalwireAuditService } from './signalwire-audit.service';
import {
  isSignalwireSipUsername,
  mintSignalwireSipPassword,
  mintSignalwireSipUsername,
  signalwireDigestA1,
  signalwireTurnCredential,
} from './signalwire-crypto';
import type { SignalwireDirectoryUser } from './signalwire-fs-xml';
import { SignalwireIdentityService, type SignalwirePrincipal } from './signalwire-identity.service';
import { SignalwireRealtime } from './signalwire-realtime';
import { SignalwireConfig } from './signalwire.config';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LINK_STATES = new Set([
  'connecting',
  'connected',
  'registered',
  'unregistered',
  'registration-failed',
  'disconnected',
  'idle',
]);

export function toSignalwireDeviceDto(device: SignalwireDevice): SignalwireDeviceDto {
  return {
    id: device.id,
    name: device.name,
    platform: device.platform,
    linkState: device.linkState,
    createdAt: device.createdAt.toISOString(),
    lastSeenAt: device.lastSeenAt.toISOString(),
    lastRegisteredAt: device.lastRegisteredAt?.toISOString() ?? null,
    revokedAt: device.revokedAt?.toISOString() ?? null,
  };
}

/**
 * Devices and their SignalWire-FreeSWITCH digest credentials.
 *
 * A credential is per device, short-lived (`SIGNALWIRE_CREDENTIAL_TTL_HOURS`, default 12),
 * rotated on every issue (the previous one is revoked in the same transaction), and stored
 * only as an RFC 2617 A1 hash. The password exists in exactly one HTTP response.
 * Revocation takes effect at the next REGISTER or INVITE challenge, because every one of
 * them is answered by a live directory lookup; the host agent also flushes the device's
 * registration when it picks up the revoke command.
 */
@Injectable()
export class SignalwireDevicesService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(SignalwireConfig) private readonly config: SignalwireConfig,
    @Inject(SignalwireAuditService) private readonly audit: SignalwireAuditService,
    @Inject(SignalwireIdentityService) private readonly identity: SignalwireIdentityService,
    @Inject(SignalwireRealtime) private readonly realtime: SignalwireRealtime,
  ) {}

  async list(userId: string): Promise<SignalwireDeviceDto[]> {
    const devices = await this.prisma.signalwireDevice.findMany({
      where: { userId },
      orderBy: { lastSeenAt: 'desc' },
      take: 50,
    });
    return devices.map(toSignalwireDeviceDto);
  }

  async enroll(
    user: SignalwirePrincipal,
    input: { id: string; name?: string; platform?: string; userAgent?: string },
  ): Promise<SignalwireDeviceDto> {
    if (!UUID.test(input.id)) throw new ConflictException('A device id must be a UUID.');
    const existing = await this.prisma.signalwireDevice.findUnique({ where: { id: input.id } });
    if (existing && existing.userId !== user.id) {
      // Never reveal whose device it is; just refuse to adopt it.
      throw new ConflictException('This device id is already in use. Reload to create a new one.');
    }
    if (existing?.revokedAt) {
      throw new ForbiddenException(
        'This device was revoked. Reload the page to enroll it again as a new device.',
      );
    }
    const name = (input.name ?? '').trim().slice(0, 80) || 'Browser';
    if (!existing) {
      const active = await this.prisma.signalwireDevice.count({
        where: { userId: user.id, revokedAt: null },
      });
      if (active >= this.config.env.deviceLimit) {
        throw new ConflictException(
          `This account already has ${active} SignalWire devices. Revoke one in Settings before adding another.`,
        );
      }
    }
    const device = await this.prisma.signalwireDevice.upsert({
      where: { id: input.id },
      create: {
        id: input.id,
        userId: user.id,
        name,
        platform: input.platform?.slice(0, 80) ?? null,
        userAgent: input.userAgent?.slice(0, 300) ?? null,
      },
      update: {
        name,
        lastSeenAt: new Date(),
        userAgent: input.userAgent?.slice(0, 300) ?? undefined,
      },
    });
    if (!existing) {
      await this.audit.log({
        userId: user.id,
        action: 'signalwire.device_enrolled',
        entityType: 'SignalwireDevice',
        entityId: device.id,
      });
    }
    return toSignalwireDeviceDto(device);
  }

  async requireOwnedDevice(userId: string, deviceId: string): Promise<SignalwireDevice> {
    if (!UUID.test(deviceId)) throw new NotFoundException('Unknown device.');
    const device = await this.prisma.signalwireDevice.findUnique({ where: { id: deviceId } });
    if (!device || device.userId !== userId) throw new NotFoundException('Unknown device.');
    if (device.revokedAt) throw new ForbiddenException('This device was revoked.');
    return device;
  }

  async revoke(user: SignalwirePrincipal, deviceId: string): Promise<{ revoked: true }> {
    if (!UUID.test(deviceId)) throw new NotFoundException('Unknown device.');
    const device = await this.prisma.signalwireDevice.findUnique({ where: { id: deviceId } });
    if (!device || device.userId !== user.id) throw new NotFoundException('Unknown device.');
    const now = new Date();
    const usernames = await this.prisma.$transaction(async (tx) => {
      const creds = await tx.signalwireSipCredential.findMany({
        where: { deviceId, revokedAt: null },
        select: { username: true },
      });
      await tx.signalwireSipCredential.updateMany({
        where: { deviceId, revokedAt: null },
        data: { revokedAt: now },
      });
      await tx.signalwireDevice.update({
        where: { id: deviceId },
        data: { revokedAt: now, linkState: 'revoked' },
      });
      return creds.map((c) => c.username);
    });
    if (usernames.length > 0 && this.config.env.sipDomain) {
      // The directory already refuses these users; this also drops a live registration.
      await this.prisma.signalwireFsCommand.create({
        data: {
          kind: 'flush_registration',
          payload: { usernames, domain: this.config.env.sipDomain },
          expiresAt: new Date(now.getTime() + 10 * 60_000),
        },
      });
    }
    await this.audit.log({
      userId: user.id,
      action: 'signalwire.device_revoked',
      entityType: 'SignalwireDevice',
      entityId: deviceId,
    });
    this.realtime.toUser(user.id, 'signalwire.device.unregistered', { deviceId, revoked: true });
    return { revoked: true };
  }

  async issueCredential(
    user: SignalwirePrincipal,
    deviceId: string,
    ip?: string,
  ): Promise<SignalwireCredentialDto> {
    this.requireSipPlatform();
    const device = await this.requireOwnedDevice(user.id, deviceId);
    const realm = this.config.env.sipDomain as string;
    const username = mintSignalwireSipUsername();
    const password = mintSignalwireSipPassword();
    const expiresAt = new Date(Date.now() + this.config.env.credentialTtlHours * 3_600_000);
    const now = new Date();
    await this.prisma.$transaction(async (tx) => {
      const previous = await tx.signalwireSipCredential.findFirst({
        where: { deviceId: device.id, revokedAt: null },
        orderBy: { createdAt: 'desc' },
        select: { id: true },
      });
      await tx.signalwireSipCredential.updateMany({
        where: { deviceId: device.id, revokedAt: null },
        data: { revokedAt: now },
      });
      await tx.signalwireSipCredential.create({
        data: {
          deviceId: device.id,
          userId: user.id,
          username,
          a1Hash: signalwireDigestA1(username, realm, password),
          realm,
          expiresAt,
          rotatedFromId: previous?.id ?? null,
        },
      });
    });
    await this.audit.log({
      userId: user.id,
      action: 'signalwire.credential_issued',
      entityType: 'SignalwireDevice',
      entityId: device.id,
      ipAddress: ip ?? null,
      metadata: { username, expiresAt: expiresAt.toISOString() },
    });
    return {
      username,
      password,
      realm,
      wssUrl: this.config.env.wssUrl as string,
      expiresAt: expiresAt.toISOString(),
      registrationExpirySeconds: this.config.env.registerExpiresSeconds,
    };
  }

  deviceConfig(userId: string): SignalwireDeviceConfigDto {
    this.requireSipPlatform();
    const env = this.config.env;
    const iceServers: SignalwireDeviceConfigDto['iceServers'] = [];
    let iceServersExpireAt: string | null = null;
    if (env.stunUrls.length > 0) iceServers.push({ urls: env.stunUrls });
    if (this.config.turnConfigured) {
      const turn = signalwireTurnCredential(env.turnSecret as string, userId, env.turnTtlSeconds);
      iceServers.push({ urls: env.turnUrls, username: turn.username, credential: turn.credential });
      iceServersExpireAt = turn.expiresAt.toISOString();
    }
    return {
      provider: 'SIGNALWIRE',
      wssUrl: env.wssUrl as string,
      sipDomain: env.sipDomain as string,
      iceServers,
      iceServersExpireAt,
      // PCMU first: it is what the carrier leg uses, so the switch need not transcode.
      codecPreferences: ['PCMU', 'PCMA', 'opus'],
      sessionTimerSeconds: env.sessionTimerSeconds,
      registerExpiresSeconds: env.registerExpiresSeconds,
      dtmf: 'rfc2833',
    };
  }

  async report(
    user: SignalwirePrincipal,
    deviceId: string,
    input: { linkState?: string; detail?: string },
  ): Promise<{ ok: true }> {
    const device = await this.requireOwnedDevice(user.id, deviceId);
    const linkState =
      input.linkState && LINK_STATES.has(input.linkState) ? input.linkState : undefined;
    const now = new Date();
    await this.prisma.signalwireDevice.update({
      where: { id: device.id },
      data: {
        lastSeenAt: now,
        linkState: linkState ?? device.linkState,
        lastRegisteredAt: linkState === 'registered' ? now : undefined,
      },
    });
    if (linkState === 'registered' && device.linkState !== 'registered') {
      this.realtime.toUser(user.id, 'signalwire.device.registered', { deviceId });
    } else if (linkState && linkState !== 'registered' && device.linkState === 'registered') {
      this.realtime.toUser(user.id, 'signalwire.device.unregistered', { deviceId, linkState });
    }
    return { ok: true };
  }

  /**
   * Directory lookup for `mod_xml_curl`. Returns null — which the controller turns into
   * "not found", i.e. a refused REGISTER — for an unknown, expired or revoked credential,
   * a revoked device, a disabled account, an account without the SignalWire grant, or a
   * different realm.
   */
  async findDirectoryUser(
    username: string,
    domain: string,
  ): Promise<SignalwireDirectoryUser | null> {
    if (!this.config.env.enabled || !this.config.env.sipDomain) return null;
    if (!isSignalwireSipUsername(username)) return null;
    if (domain && domain.toLowerCase() !== this.config.env.sipDomain) return null;
    const credential = await this.prisma.signalwireSipCredential.findUnique({
      where: { username },
      include: { device: true },
    });
    if (!credential || credential.revokedAt || credential.expiresAt.getTime() <= Date.now())
      return null;
    if (credential.device.revokedAt) return null;
    if (credential.realm !== this.config.env.sipDomain) return null;
    if (!(await this.identity.userMayUsePlatform(credential.userId))) return null;
    if (!credential.lastUsedAt || Date.now() - credential.lastUsedAt.getTime() > 60_000) {
      await this.prisma.signalwireSipCredential
        .update({ where: { id: credential.id }, data: { lastUsedAt: new Date() } })
        .catch(() => undefined);
    }
    return {
      username: credential.username,
      a1Hash: credential.a1Hash,
      domain: credential.realm,
      deviceId: credential.deviceId,
      userId: credential.userId,
    };
  }

  /** The live credential behind a digest-authenticated SIP user, for the dialplan path. */
  async activeCredential(username: string) {
    if (!isSignalwireSipUsername(username)) return null;
    const credential = await this.prisma.signalwireSipCredential.findUnique({
      where: { username },
      include: { device: true },
    });
    if (!credential || credential.revokedAt || credential.expiresAt.getTime() <= Date.now())
      return null;
    if (credential.device.revokedAt) return null;
    return credential;
  }

  private requireSipPlatform(): void {
    if (!this.config.env.enabled) {
      throw new ServiceUnavailableException(
        'The SignalWire platform is not enabled on this server.',
      );
    }
    if (!this.config.sipConfigured) {
      throw new ServiceUnavailableException(
        'The SignalWire call server is not configured yet (WSS URL, SIP domain or switch secret missing).',
      );
    }
  }
}
