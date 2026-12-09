import type { Readable } from 'node:stream';

import { Injectable, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import type { PstnProvider, PstnRegistrationDto } from '@pstn-twilio/shared';

import { PrismaService } from '../prisma/prisma.service';
import { RecordingStorageService } from '../recordings/recording-storage.service';
import { SoftphoneDevicesService } from '../softphone/softphone-devices.service';
import { SoftphoneConfig } from '../softphone/softphone.config';

/**
 * Two pieces of the shared FreeSWITCH platform that both new portals need and that
 * must behave identically for both: device registration and recording playback.
 *
 * Registration deliberately reuses `SoftphoneDevicesService.issueCredential`, so a
 * VoIP.ms browser and a BulkVS browser are the same kind of SIP endpoint with the
 * same short TTL, the same rotation and the same revocation. A second credential
 * scheme would be a second thing to get wrong.
 *
 * Playback reads the same R2 object the existing platform writes and enforces
 * ownership through the call's `userId` *and* `provider`, so a VoIP.ms page cannot
 * stream a Telnyx recording even with a valid id.
 */

export interface PstnRecordingRow {
  id: string;
  callId: string | null;
  status: string;
  durationSeconds: number | null;
  contentType: string;
  sizeBytes: number | null;
  startedAt: string | null;
  storedAt: string | null;
  ready: boolean;
}

@Injectable()
export class PstnRecordingsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: RecordingStorageService,
  ) {}

  async list(userId: string, provider: PstnProvider): Promise<PstnRecordingRow[]> {
    const rows = await this.prisma.softphoneRecording.findMany({
      where: { call: { userId, provider } },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
    return rows.map((row) => ({
      id: row.id,
      callId: row.callId,
      status: row.status,
      durationSeconds: row.durationSeconds,
      contentType: row.contentType ?? 'audio/wav',
      sizeBytes: row.sizeBytes,
      startedAt: row.createdAt.toISOString(),
      storedAt: row.storedAt?.toISOString() ?? null,
      ready: row.status === 'COMPLETED' && row.storedAt !== null && row.storageKey !== null,
    }));
  }

  /** Streams the object behind an authenticated, ownership-checked request. */
  async open(
    userId: string,
    provider: PstnProvider,
    recordingId: string,
  ): Promise<{ stream: Readable; contentType: string; filename: string }> {
    if (!this.storage.enabled) {
      throw new ServiceUnavailableException(
        'Recording storage is not configured, so recordings cannot be played.',
      );
    }
    const row = await this.prisma.softphoneRecording.findFirst({
      where: { id: recordingId, call: { userId, provider } },
      include: { call: { select: { providerCallId: true } } },
    });
    if (!row) throw new NotFoundException('Recording not found.');
    if (!row.storageKey) {
      throw new NotFoundException('That recording has not been stored yet.');
    }

    const object = await this.storage.get(row.storageKey);
    return {
      stream: object.stream,
      contentType: object.contentType || row.contentType || 'audio/wav',
      filename: `${row.providerRecordingId}.wav`,
    };
  }
}

@Injectable()
export class PstnRegistrationService {
  private readonly logger = new Logger(PstnRegistrationService.name);

  /**
   * Enrols the device if this is its first visit, then mints a credential. Enrol
   * is idempotent; minting rotates any previous credential for the device in the
   * same transaction, so a device never has two live credentials.
   */
  async ensureAndMint(
    userId: string,
    provider: PstnProvider,
    deviceId: string,
    name?: string,
    platform?: string,
  ): Promise<PstnRegistrationDto> {
    try {
      await this.devices.enrollDevice(userId, {
        id: deviceId,
        name: name ?? 'Browser softphone',
        ...(platform ? { platform } : {}),
      });
    } catch (error) {
      // An already-enrolled device is the normal case on every visit after the
      // first; anything else surfaces when the credential mint is attempted.
      this.logger.debug(`Enrol skipped for device ${deviceId}: ${String(error)}`);
    }
    return this.mint(userId, provider, deviceId);
  }

  constructor(
    private readonly devices: SoftphoneDevicesService,
    private readonly softphoneConfig: SoftphoneConfig,
  ) {}

  /**
   * Mints a browser SIP credential. The provider is recorded on the response only
   * as a label: the credential itself is provider-independent, because both portals
   * register into the same `internal` Sofia profile and are separated by the
   * dialplan, not by which profile admitted them.
   */
  async mint(
    userId: string,
    provider: PstnProvider,
    deviceId: string,
  ): Promise<PstnRegistrationDto> {
    if (!this.softphoneConfig.registrationReady) {
      throw new ServiceUnavailableException(
        'The browser SIP transport is not configured on this server (SOFTPHONE_WSS_URL).',
      );
    }
    const issued = await this.devices.issueCredential(userId, deviceId);
    return {
      provider,
      deviceId,
      username: issued.username,
      password: issued.password,
      realm: issued.realm,
      sipUri: issued.wssUrl,
      expiresAt: issued.expiresAt,
      iceServers: issued.iceServers.map((server) => ({
        urls: Array.isArray(server.urls) ? server.urls : [server.urls],
        ...(server.username ? { username: server.username } : {}),
        ...(server.credential ? { credential: server.credential } : {}),
      })),
      codecs: issued.codecPreferences,
    };
  }
}
