import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { SoftphoneRecordingDto } from '@pstn-twilio/shared';

import { PrismaService } from '../prisma/prisma.service';
import { RecordingStorageService, audioExtension } from '../recordings/recording-storage.service';

import { SoftphoneConfig } from './softphone.config';

/**
 * Recording metadata, upload confirmation and authenticated playback.
 *
 * The integrity rule this file exists to enforce: **a recording is marked ready
 * only after the stored object's size has been verified and the database row has
 * been updated. Only then may the local spool file be removed.** That ordering is
 * what makes an R2 outage a delay rather than a data loss, and it is why the
 * bridge's confirm call carries the byte count it uploaded.
 */

export interface RecordingConfirmInput {
  providerRecordingId: string;
  providerCallId?: string | null;
  /** Where the bridge left the file. Cleared only after the row is marked stored. */
  spoolPath?: string | null;
  sizeBytes: number;
  durationSeconds?: number | null;
  channels?: number | null;
}

@Injectable()
export class SoftphoneRecordingsService {
  private readonly logger = new Logger(SoftphoneRecordingsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: RecordingStorageService,
    private readonly config: SoftphoneConfig,
  ) {}

  /** Object key namespace. Deliberately not `recordings/…`, which Twilio owns. */
  keyFor(input: {
    providerRecordingId: string;
    callId: string | null;
    contentType: string;
    at: Date;
  }): string {
    const month = String(input.at.getUTCMonth() + 1).padStart(2, '0');
    const call = (input.callId ?? 'unlinked').replace(/[^A-Za-z0-9_-]/g, '');
    const name = input.providerRecordingId.replace(/[^A-Za-z0-9_-]/g, '');
    return `softphone/recordings/${input.at.getUTCFullYear()}/${month}/${call}/${name}.${audioExtension(input.contentType)}`;
  }

  /**
   * Records that the bridge uploaded an object, and verifies the stored size
   * against what the bridge says it uploaded. A mismatch is a hard failure: the
   * row stays unstored and the local file stays put.
   */
  async confirm(
    input: RecordingConfirmInput,
  ): Promise<{ verified: boolean; storageKey: string | null; reason?: string }> {
    if (!this.storage.enabled) {
      return { verified: false, storageKey: null, reason: 'storage-not-configured' };
    }

    const call = input.providerCallId
      ? await this.prisma.softphoneCall.findUnique({
          where: {
            provider_providerCallId: {
              provider: 'FREESWITCH',
              providerCallId: input.providerCallId,
            },
          },
          select: { id: true, userId: true },
        })
      : null;

    const contentType = 'audio/wav';
    const key = this.keyFor({
      providerRecordingId: input.providerRecordingId,
      callId: call?.id ?? null,
      contentType,
      at: new Date(),
    });

    const storedSize = await this.storage.size(key).catch(() => null);
    if (storedSize === null) {
      await this.recordFailure(
        input,
        key,
        `Object not found in storage after upload of ${input.sizeBytes} bytes`,
      );
      return { verified: false, storageKey: key, reason: 'object-missing' };
    }
    if (storedSize !== input.sizeBytes) {
      await this.recordFailure(
        input,
        key,
        `Stored size ${storedSize} does not match uploaded ${input.sizeBytes}`,
      );
      return { verified: false, storageKey: key, reason: 'size-mismatch' };
    }

    const tooShort =
      (input.durationSeconds ?? 0) < this.config.env.recordingsMinSeconds &&
      (input.durationSeconds ?? 0) > 0;

    await this.prisma.softphoneRecording.upsert({
      where: {
        provider_providerRecordingId: {
          provider: 'FREESWITCH',
          providerRecordingId: input.providerRecordingId,
        },
      },
      create: {
        provider: 'FREESWITCH',
        providerRecordingId: input.providerRecordingId,
        callId: call?.id ?? null,
        userId: call?.userId ?? null,
        kind: 'call',
        status: tooShort ? 'ABSENT' : 'COMPLETED',
        channels: input.channels ?? 2,
        durationSeconds: input.durationSeconds ?? null,
        contentType,
        sizeBytes: storedSize,
        storageKey: key,
        storedAt: new Date(),
        spoolPath: input.spoolPath ?? null,
      },
      update: {
        callId: call?.id ?? undefined,
        userId: call?.userId ?? undefined,
        status: tooShort ? 'ABSENT' : 'COMPLETED',
        channels: input.channels ?? undefined,
        durationSeconds: input.durationSeconds ?? undefined,
        contentType,
        sizeBytes: storedSize,
        storageKey: key,
        storedAt: new Date(),
        spoolPath: input.spoolPath ?? null,
        uploadError: null,
      },
    });

    return { verified: true, storageKey: key };
  }

  /**
   * Records a failed upload. The spool file must NOT be deleted when this is
   * called — the caller checks `verified` first.
   */
  async recordFailure(
    input: RecordingConfirmInput,
    key: string | null,
    error: string,
  ): Promise<void> {
    this.logger.warn(`Recording ${input.providerRecordingId} not verified: ${error}`);
    await this.prisma.softphoneRecording
      .upsert({
        where: {
          provider_providerRecordingId: {
            provider: 'FREESWITCH',
            providerRecordingId: input.providerRecordingId,
          },
        },
        create: {
          provider: 'FREESWITCH',
          providerRecordingId: input.providerRecordingId,
          kind: 'call',
          status: 'FAILED',
          sizeBytes: input.sizeBytes,
          durationSeconds: input.durationSeconds ?? null,
          storageKey: key,
          spoolPath: input.spoolPath ?? null,
          uploadAttempts: 1,
          uploadError: error.slice(0, 500),
        },
        update: {
          status: 'FAILED',
          uploadAttempts: { increment: 1 },
          uploadError: error.slice(0, 500),
          storageKey: key,
        },
      })
      .catch(() => undefined);
  }

  async listForUser(
    userId: string,
    options: { limit?: number } = {},
  ): Promise<SoftphoneRecordingDto[]> {
    const rows = await this.prisma.softphoneRecording.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      take: Math.min(Math.max(options.limit ?? 50, 1), 200),
    });
    return rows.map((row) => ({
      id: row.id,
      callId: row.callId,
      kind: row.kind === 'voicemail' ? 'voicemail' : 'call',
      status: row.status,
      channels: row.channels,
      durationSeconds: row.durationSeconds,
      sizeBytes: row.sizeBytes,
      contentType: row.contentType,
      playable: row.status === 'COMPLETED' && row.storedAt !== null && row.storageKey !== null,
      heardAt: row.heardAt?.toISOString() ?? null,
      createdAt: row.createdAt.toISOString(),
    }));
  }

  /**
   * Streams a recording to its owner.
   *
   * Authorisation is the JWT plus the owner check on the row, evaluated on every
   * request. There is deliberately no signed public URL: a URL that works without
   * a session is a URL that leaks when it is pasted somewhere.
   */
  async openForUser(
    userId: string,
    recordingId: string,
  ): Promise<{ stream: NodeJS.ReadableStream; contentType: string }> {
    const row = await this.prisma.softphoneRecording.findFirst({
      where: { id: recordingId, userId },
    });
    if (!row) throw new NotFoundException('Recording not found.');
    if (row.status !== 'COMPLETED' || !row.storageKey || !row.storedAt) {
      throw new NotFoundException('That recording has not been stored yet.');
    }
    const stored = await this.storage.get(row.storageKey);
    return {
      stream: stored.stream,
      contentType: stored.contentType || row.contentType || 'audio/wav',
    };
  }

  async markHeard(userId: string, recordingId: string): Promise<{ heardAt: string }> {
    const row = await this.prisma.softphoneRecording.findFirst({
      where: { id: recordingId, userId },
      select: { id: true, heardAt: true },
    });
    if (!row) throw new NotFoundException('Recording not found.');
    const heardAt = row.heardAt ?? new Date();
    await this.prisma.softphoneRecording.update({ where: { id: row.id }, data: { heardAt } });
    return { heardAt: heardAt.toISOString() };
  }
}
