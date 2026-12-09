import { Readable } from 'stream';

import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { CallDirection, CallStatus, RecordingStatus, UserRole } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';

import { RecordingMediaService } from '../recordings/recording-media.service';

import { decodeCursor, encodeCursor } from './calls.mapper';
import { CallsService } from './calls.service';

function buildService(
  overrides: { prisma?: any; twilio?: any; audit?: any; realtime?: any; storage?: any } = {},
) {
  const prisma = overrides.prisma ?? {
    phoneNumber: { findUnique: vi.fn() },
    call: { findUnique: vi.fn(), findMany: vi.fn(), findFirst: vi.fn(), update: vi.fn() },
  };
  const twilio = overrides.twilio ?? {
    client: { calls: vi.fn(() => ({ update: vi.fn().mockResolvedValue({}) })) },
    fetchRecordingMedia: vi.fn(),
  };
  const audit = overrides.audit ?? { log: vi.fn().mockResolvedValue(undefined) };
  const realtime = overrides.realtime ?? { callStatusUpdated: vi.fn() };
  const storage = overrides.storage ?? { get: vi.fn() };
  const media = new RecordingMediaService(prisma, twilio, storage);
  return {
    service: new CallsService(prisma, twilio, audit, realtime, media),
    prisma,
    twilio,
    audit,
    realtime,
    storage,
  };
}

describe('CallsService.list', () => {
  it('filters recorded calls by number before pagination, across both directions', async () => {
    const { service, prisma } = buildService();
    prisma.phoneNumber.findUnique.mockResolvedValue({ id: 'pn1', userId: 'u1' });
    prisma.call.findMany.mockResolvedValue([]);
    const at = new Date('2026-10-01T00:00:00Z');

    await service.list({ userId: 'u1', role: UserRole.OWNER }, 'pn1', {
      limit: 50,
      hasRecordings: true,
      cursor: encodeCursor(at, 'older-call'),
    });

    expect(prisma.call.findMany).toHaveBeenCalledWith({
      where: {
        phoneNumberId: 'pn1',
        recordings: { some: { status: RecordingStatus.COMPLETED } },
        OR: [{ createdAt: { lt: at } }, { AND: [{ createdAt: at }, { id: { lt: 'older-call' } }] }],
      },
      include: { recordings: { orderBy: { createdAt: 'desc' } } },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: 50,
    });
  });

  it('enforces ownership when listing recordings', async () => {
    const { service, prisma } = buildService();
    prisma.phoneNumber.findUnique.mockResolvedValue({ id: 'pn1', userId: 'someone-else' });
    await expect(
      service.list({ userId: 'u1', role: UserRole.VIEWER }, 'pn1', {
        limit: 50,
        hasRecordings: true,
      }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(prisma.call.findMany).not.toHaveBeenCalled();
  });

  it('rejects ownership when actor is not OWNER and does not own the number', async () => {
    const prisma = {
      phoneNumber: {
        findUnique: vi.fn().mockResolvedValue({ id: 'pn1', userId: 'someone-else' }),
      },
      call: { findMany: vi.fn() },
    };
    const { service } = buildService({ prisma });
    await expect(
      service.list({ userId: 'u1', role: UserRole.VIEWER }, 'pn1', { limit: 50 }),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('returns a paginated DTO with nextCursor when results fill the page', async () => {
    const phoneNumber = { id: 'pn1', userId: 'u1' };
    const baseCall = {
      id: 'c1',
      phoneNumberId: 'pn1',
      twilioCallSid: 'CA1',
      direction: CallDirection.OUTBOUND,
      fromE164: '+15552222222',
      toE164: '+15551111111',
      selectedCallerId: '+15552222222',
      destinationE164: '+15551111111',
      status: CallStatus.COMPLETED,
      durationSeconds: 30,
      startedAt: new Date('2026-05-19T00:00:00Z'),
      answeredAt: null,
      endedAt: null,
      createdAt: new Date('2026-05-19T00:00:00Z'),
    };
    const rows = Array.from({ length: 2 }, (_, i) => ({
      ...baseCall,
      id: `c${i + 1}`,
      createdAt: new Date(`2026-05-19T0${i}:00:00Z`),
    }));
    const prisma = {
      phoneNumber: { findUnique: vi.fn().mockResolvedValue(phoneNumber) },
      call: { findMany: vi.fn().mockResolvedValue(rows) },
    };
    const { service } = buildService({ prisma });

    const result = await service.list({ userId: 'u1', role: UserRole.OWNER }, 'pn1', { limit: 2 });
    expect(result.items).toHaveLength(2);
    expect(result.nextCursor).not.toBeNull();
    expect(decodeCursor(result.nextCursor!)).toEqual({
      t: rows[1].createdAt.toISOString(),
      id: 'c2',
    });
  });

  it('rejects an invalid cursor string', async () => {
    const prisma = {
      phoneNumber: { findUnique: vi.fn().mockResolvedValue({ id: 'pn1', userId: 'u1' }) },
      call: { findMany: vi.fn() },
    };
    const { service } = buildService({ prisma });
    await expect(
      service.list({ userId: 'u1', role: UserRole.OWNER }, 'pn1', {
        limit: 10,
        cursor: '!!!not-base64!!!',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe('CallsService.findByOutboundIntent', () => {
  const intent = {
    id: 'intent1',
    userId: 'u1',
    phoneNumberId: 'pn1',
    consumedByCallSid: 'CA1',
  };
  const call = {
    id: 'c1',
    phoneNumberId: 'pn1',
    twilioCallSid: 'CA1',
    direction: CallDirection.OUTBOUND,
    fromE164: 'user_u1_number_pn1',
    toE164: '+15551111111',
    selectedCallerId: '+15552222222',
    destinationE164: '+15551111111',
    status: CallStatus.COMPLETED,
    durationSeconds: 12,
    startedAt: new Date('2026-09-14T00:00:00Z'),
    answeredAt: new Date('2026-09-14T00:00:02Z'),
    endedAt: new Date('2026-09-14T00:00:14Z'),
    createdAt: new Date('2026-09-14T00:00:00Z'),
    recordings: [
      {
        id: 'rec1',
        twilioCallSid: 'CA1',
        twilioRecordingSid: 'RE1',
        recordingUrl: null,
        status: RecordingStatus.COMPLETED,
        durationSeconds: 12,
        channels: 2,
        source: 'DialVerb',
        track: 'both',
        startedAt: null,
        createdAt: new Date('2026-09-14T00:00:15Z'),
      },
    ],
  };

  function prismaWith(intentRow: unknown, callRow: unknown = call) {
    return {
      phoneNumber: { findUnique: vi.fn().mockResolvedValue({ id: 'pn1', userId: 'u1' }) },
      outboundCallIntent: { findUnique: vi.fn().mockResolvedValue(intentRow) },
      call: { findUnique: vi.fn().mockResolvedValue(callRow) },
    };
  }

  it('returns the call and its recordings once Twilio has consumed the intent', async () => {
    const prisma = prismaWith(intent);
    const { service } = buildService({ prisma });

    const result = await service.findByOutboundIntent(
      { userId: 'u1', role: UserRole.ADMIN },
      'pn1',
      'intent1',
    );

    expect(prisma.call.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { twilioCallSid: 'CA1' } }),
    );
    expect(result).toEqual(
      expect.objectContaining({
        id: 'c1',
        recordings: [expect.objectContaining({ id: 'rec1', status: RecordingStatus.COMPLETED })],
      }),
    );
  });

  it('returns null while the call has not reached Twilio yet', async () => {
    const prisma = prismaWith({ ...intent, consumedByCallSid: null });
    const { service } = buildService({ prisma });

    await expect(
      service.findByOutboundIntent({ userId: 'u1', role: UserRole.ADMIN }, 'pn1', 'intent1'),
    ).resolves.toBeNull();
    expect(prisma.call.findUnique).not.toHaveBeenCalled();
  });

  it('hides an outbound intent created by another user', async () => {
    const prisma = prismaWith({ ...intent, userId: 'someone-else' });
    const { service } = buildService({ prisma });

    await expect(
      service.findByOutboundIntent({ userId: 'u1', role: UserRole.ADMIN }, 'pn1', 'intent1'),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('rejects an intent that belongs to a different number', async () => {
    const prisma = prismaWith({ ...intent, phoneNumberId: 'pn2' });
    const { service } = buildService({ prisma });

    await expect(
      service.findByOutboundIntent({ userId: 'u1', role: UserRole.OWNER }, 'pn1', 'intent1'),
    ).rejects.toBeInstanceOf(NotFoundException);
  });
});

describe('CallsService.findLastDial', () => {
  it('returns the most recent outbound dial to the normalized destination', async () => {
    const createdAt = new Date('2026-06-07T18:31:57.652Z');
    const prisma = {
      phoneNumber: { findUnique: vi.fn().mockResolvedValue({ id: 'pn1', userId: 'u1' }) },
      call: {
        findFirst: vi.fn().mockResolvedValue({
          id: 'c1',
          startedAt: null,
          createdAt,
        }),
      },
    };
    const { service } = buildService({ prisma });

    const result = await service.findLastDial(
      { userId: 'u1', role: UserRole.OWNER },
      'pn1',
      'Call now: (530) 441-9961',
    );

    expect(prisma.call.findFirst).toHaveBeenCalledWith({
      where: {
        phoneNumberId: 'pn1',
        direction: CallDirection.OUTBOUND,
        destinationE164: '+15304419961',
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
    expect(result).toEqual({
      callId: 'c1',
      destinationNumber: '+15304419961',
      lastDialedAt: createdAt.toISOString(),
    });
  });

  it('returns null when the destination was not dialed before', async () => {
    const prisma = {
      phoneNumber: { findUnique: vi.fn().mockResolvedValue({ id: 'pn1', userId: 'u1' }) },
      call: { findFirst: vi.fn().mockResolvedValue(null) },
    };
    const { service } = buildService({ prisma });

    await expect(
      service.findLastDial({ userId: 'u1', role: UserRole.OWNER }, 'pn1', '+15304419961'),
    ).resolves.toBeNull();
  });

  it('rejects invalid destinations before querying calls', async () => {
    const prisma = {
      phoneNumber: { findUnique: vi.fn().mockResolvedValue({ id: 'pn1', userId: 'u1' }) },
      call: { findFirst: vi.fn() },
    };
    const { service } = buildService({ prisma });

    await expect(
      service.findLastDial({ userId: 'u1', role: UserRole.OWNER }, 'pn1', 'not a phone'),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.call.findFirst).not.toHaveBeenCalled();
  });
});

describe('CallsService.findLastDialed', () => {
  it('returns the newest outbound destination, whatever it was', async () => {
    const createdAt = new Date('2026-11-02T09:15:00.000Z');
    const prisma = {
      phoneNumber: { findUnique: vi.fn().mockResolvedValue({ id: 'pn1', userId: 'u1' }) },
      call: {
        findFirst: vi.fn().mockResolvedValue({
          id: 'c9',
          destinationE164: '+15125550101',
          startedAt: null,
          createdAt,
        }),
      },
    };
    const { service } = buildService({ prisma });

    const result = await service.findLastDialed({ userId: 'u1', role: UserRole.OWNER }, 'pn1');

    // One indexed read, and only the columns Recall needs.
    expect(prisma.call.findFirst).toHaveBeenCalledWith({
      where: {
        phoneNumberId: 'pn1',
        direction: CallDirection.OUTBOUND,
        destinationE164: { not: null },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { id: true, destinationE164: true, startedAt: true, createdAt: true },
    });
    expect(result).toEqual({
      callId: 'c9',
      destinationNumber: '+15125550101',
      lastDialedAt: createdAt.toISOString(),
    });
  });

  it('is null before the line has dialled anything', async () => {
    const prisma = {
      phoneNumber: { findUnique: vi.fn().mockResolvedValue({ id: 'pn1', userId: 'u1' }) },
      call: { findFirst: vi.fn().mockResolvedValue(null) },
    };
    const { service } = buildService({ prisma });

    await expect(
      service.findLastDialed({ userId: 'u1', role: UserRole.OWNER }, 'pn1'),
    ).resolves.toBeNull();
  });
});

describe('CallsService.listVoicemail', () => {
  it('returns voicemail recordings across provisioned numbers', async () => {
    const createdAt = new Date('2026-05-19T00:00:00Z');
    const prisma = {
      callRecording: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: 'rec1',
            twilioCallSid: 'CA1',
            twilioRecordingSid: 'RE1',
            source: 'voicemail',
            status: RecordingStatus.COMPLETED,
            durationSeconds: 18,
            startedAt: createdAt,
            createdAt,
            call: {
              id: 'c1',
              phoneNumberId: 'pn1',
              fromE164: '+15551111111',
              toE164: '+15552222222',
              phoneNumber: {
                id: 'pn1',
                phoneNumberE164: '+15552222222',
                friendlyName: 'Main line',
              },
            },
          },
        ]),
      },
    };
    const { service } = buildService({ prisma });

    const result = await service.listVoicemail({ limit: 25 });

    expect(prisma.callRecording.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ source: 'voicemail' }),
        take: 25,
      }),
    );
    expect(result.items).toEqual([
      expect.objectContaining({
        id: 'rec1',
        callId: 'c1',
        phoneNumberId: 'pn1',
        phoneNumberE164: '+15552222222',
        phoneNumberFriendlyName: 'Main line',
        from: '+15551111111',
        durationSeconds: 18,
      }),
    ]);
  });

  it('rejects an invalid voicemail cursor string', async () => {
    const { service } = buildService();

    await expect(service.listVoicemail({ limit: 10, cursor: 'bad' })).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });
});

describe('CallsService.hangup', () => {
  it('throws NotFound for missing call', async () => {
    const prisma = {
      phoneNumber: { findUnique: vi.fn() },
      call: { findUnique: vi.fn().mockResolvedValue(null), update: vi.fn() },
    };
    const { service } = buildService({ prisma });
    await expect(
      service.hangup({ userId: 'u1', role: UserRole.OWNER }, 'c-missing'),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('refuses to hang up a non-active call (e.g. COMPLETED)', async () => {
    const prisma = {
      phoneNumber: { findUnique: vi.fn().mockResolvedValue({ id: 'pn1', userId: 'u1' }) },
      call: {
        findUnique: vi.fn().mockResolvedValue({
          id: 'c1',
          phoneNumberId: 'pn1',
          twilioCallSid: 'CA1',
          status: CallStatus.COMPLETED,
        }),
        update: vi.fn(),
      },
    };
    const { service } = buildService({ prisma });
    await expect(
      service.hangup({ userId: 'u1', role: UserRole.OWNER }, 'c1'),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('updates Twilio + DB, audits, and emits status event for an active call', async () => {
    const existing = {
      id: 'c1',
      phoneNumberId: 'pn1',
      twilioCallSid: 'CA1',
      status: CallStatus.IN_PROGRESS,
    };
    const updated = {
      ...existing,
      status: CallStatus.COMPLETED,
      direction: CallDirection.OUTBOUND,
      fromE164: '+15552222222',
      toE164: '+15551111111',
      selectedCallerId: '+15552222222',
      destinationE164: '+15551111111',
      durationSeconds: 10,
      startedAt: new Date('2026-05-19T00:00:00Z'),
      answeredAt: new Date('2026-05-19T00:00:01Z'),
      endedAt: new Date('2026-05-19T00:00:11Z'),
      createdAt: new Date('2026-05-19T00:00:00Z'),
    };
    const update = vi.fn().mockResolvedValue({});
    const prisma = {
      phoneNumber: { findUnique: vi.fn().mockResolvedValue({ id: 'pn1', userId: 'u1' }) },
      call: {
        findUnique: vi.fn().mockResolvedValue(existing),
        update: vi.fn().mockResolvedValue(updated),
      },
    };
    const twilio = { client: { calls: vi.fn(() => ({ update })) } };
    const { service, audit, realtime } = buildService({ prisma, twilio });

    const result = await service.hangup({ userId: 'u1', role: UserRole.OWNER }, 'c1');

    expect(twilio.client.calls).toHaveBeenCalledWith('CA1');
    expect(update).toHaveBeenCalledWith({ status: 'completed' });
    expect(prisma.call.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'c1' },
        data: expect.objectContaining({ status: CallStatus.COMPLETED }),
      }),
    );
    expect(audit.log).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'call.hangup', entityId: 'c1' }),
    );
    expect(realtime.callStatusUpdated).toHaveBeenCalledTimes(1);
    expect(result.id).toBe('c1');
    expect(result.status).toBe(CallStatus.COMPLETED);
  });
});

describe('CallsService.recordAudioReport', () => {
  const audio = {
    seconds: 36,
    micLevel: 0.12,
    remoteLevel: 0.09,
    micActiveSeconds: 30,
    remoteActiveSeconds: 28,
    mosAverage: 4.3,
    mosMin: 4.1,
    packetLossPct: 0.2,
    packetsReceived: 1800,
    packetsLost: 3,
    jitterMsAverage: 4,
    rttMsAverage: 40,
    codec: 'opus',
    edge: 'frankfurt',
    warnings: [],
  };
  const OWN = 'CA' + '1'.repeat(32);
  const PARENT = 'CA' + '2'.repeat(32);

  function prismaWith(call: unknown, owner = 'u1') {
    return {
      phoneNumber: { findUnique: vi.fn().mockResolvedValue({ id: 'pn1', userId: owner }) },
      call: { findFirst: vi.fn().mockResolvedValue(call) },
    };
  }

  it('files the report under the call it measured, as an audit entry (levels only)', async () => {
    const prisma = prismaWith({ id: 'c1', phoneNumberId: 'pn1', twilioCallSid: OWN });
    const { service, audit } = buildService({ prisma });
    await expect(
      service.recordAudioReport({ userId: 'u1', role: UserRole.OPERATOR }, { callSid: OWN, audio }),
    ).resolves.toEqual({ recorded: true, callId: 'c1' });
    expect(prisma.call.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { twilioCallSid: { in: [OWN] } } }),
    );
    expect(audit.log).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'call.audio_report',
        entityType: 'Call',
        entityId: 'c1',
        metadata: { callSid: OWN, ...audio },
      }),
    );
  });

  it("finds an answered incoming call by the caller's leg (the browser's parent)", async () => {
    const prisma = prismaWith({ id: 'c2', phoneNumberId: 'pn1', twilioCallSid: PARENT });
    const { service } = buildService({ prisma });
    await service.recordAudioReport(
      { userId: 'u1', role: UserRole.OPERATOR },
      { callSid: OWN, parentCallSid: PARENT, audio },
    );
    expect(prisma.call.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { twilioCallSid: { in: [OWN, PARENT] } } }),
    );
  });

  it("refuses an unknown call and someone else's call, and records nothing", async () => {
    const unknown = buildService({ prisma: prismaWith(null) });
    await expect(
      unknown.service.recordAudioReport(
        { userId: 'u1', role: UserRole.OPERATOR },
        { callSid: OWN, audio },
      ),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(unknown.audit.log).not.toHaveBeenCalled();

    const foreign = buildService({
      prisma: prismaWith({ id: 'c3', phoneNumberId: 'pn1', twilioCallSid: OWN }, 'someone-else'),
    });
    await expect(
      foreign.service.recordAudioReport(
        { userId: 'u1', role: UserRole.OPERATOR },
        { callSid: OWN, audio },
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(foreign.audit.log).not.toHaveBeenCalled();
  });
});

describe('CallsService.getRecordingMedia', () => {
  const baseCall = {
    id: 'c1',
    phoneNumberId: 'pn1',
    twilioCallSid: 'CA1',
    status: CallStatus.COMPLETED,
    recordings: [
      {
        id: 'rec1',
        twilioCallSid: 'CA1',
        twilioRecordingSid: 'RE1',
        status: RecordingStatus.COMPLETED,
      },
    ],
  };

  it('throws NotFound when recording does not belong to the call', async () => {
    const prisma = {
      phoneNumber: { findUnique: vi.fn().mockResolvedValue({ id: 'pn1', userId: 'u1' }) },
      call: { findUnique: vi.fn().mockResolvedValue(baseCall) },
    };
    const { service } = buildService({ prisma });

    await expect(
      service.getRecordingMedia({ userId: 'u1', role: UserRole.OWNER }, 'pn1', 'c1', 'missing'),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('rejects recordings that are not completed yet', async () => {
    const prisma = {
      phoneNumber: { findUnique: vi.fn().mockResolvedValue({ id: 'pn1', userId: 'u1' }) },
      call: {
        findUnique: vi.fn().mockResolvedValue({
          ...baseCall,
          recordings: [{ ...baseCall.recordings[0], status: RecordingStatus.IN_PROGRESS }],
        }),
      },
    };
    const { service } = buildService({ prisma });

    await expect(
      service.getRecordingMedia({ userId: 'u1', role: UserRole.OWNER }, 'pn1', 'c1', 'rec1'),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('fetches completed recording media through Twilio after ownership checks', async () => {
    const prisma = {
      phoneNumber: { findUnique: vi.fn().mockResolvedValue({ id: 'pn1', userId: 'u1' }) },
      call: { findUnique: vi.fn().mockResolvedValue(baseCall) },
    };
    const twilio = {
      client: { calls: vi.fn() },
      fetchRecordingMedia: vi.fn().mockResolvedValue({
        stream: Readable.from(Buffer.from('mp3-bytes')),
        contentType: 'audio/mpeg',
      }),
    };
    const { service } = buildService({ prisma, twilio });

    const media = await service.getRecordingMedia(
      { userId: 'u1', role: UserRole.OWNER },
      'pn1',
      'c1',
      'rec1',
    );

    expect(twilio.fetchRecordingMedia).toHaveBeenCalledWith('RE1');
    expect(media.contentType).toBe('audio/mpeg');
    expect(media.filename).toBe('RE1.mp3');
    expect(media.stream).toBeInstanceOf(Readable);
  });

  it('serves an archived or browser recording from storage, not Twilio', async () => {
    const prisma = {
      phoneNumber: { findUnique: vi.fn().mockResolvedValue({ id: 'pn1', userId: 'u1' }) },
      call: {
        findUnique: vi.fn().mockResolvedValue({
          ...baseCall,
          recordings: [
            {
              id: 'rec2',
              twilioCallSid: 'CA1',
              twilioRecordingSid: null,
              status: RecordingStatus.COMPLETED,
              source: 'browser',
              storageKey: 'recordings/2026/10/CA1/rec2.webm',
            },
          ],
        }),
      },
    };
    const twilio = { client: { calls: vi.fn() }, fetchRecordingMedia: vi.fn() };
    const storage = {
      get: vi.fn().mockResolvedValue({
        stream: Readable.from(Buffer.from('webm-bytes')),
        contentType: 'audio/webm',
      }),
    };
    const { service } = buildService({ prisma, twilio, storage });

    const media = await service.getRecordingMedia(
      { userId: 'u1', role: UserRole.OWNER },
      'pn1',
      'c1',
      'rec2',
    );

    expect(storage.get).toHaveBeenCalledWith('recordings/2026/10/CA1/rec2.webm');
    expect(twilio.fetchRecordingMedia).not.toHaveBeenCalled();
    expect(media.contentType).toBe('audio/webm');
    expect(media.filename).toBe('rec2.webm');
  });

  it('falls back to storage when the archiver deleted the Twilio copy mid-request', async () => {
    const prisma = {
      phoneNumber: { findUnique: vi.fn().mockResolvedValue({ id: 'pn1', userId: 'u1' }) },
      call: { findUnique: vi.fn().mockResolvedValue(baseCall) },
      callRecording: {
        findUnique: vi.fn().mockResolvedValue({ storageKey: 'recordings/2026/10/CA1/RE1.mp3' }),
      },
    };
    const twilio = {
      client: { calls: vi.fn() },
      fetchRecordingMedia: vi.fn().mockRejectedValue(new Error('404')),
    };
    const storage = {
      get: vi.fn().mockResolvedValue({
        stream: Readable.from(Buffer.from('mp3-bytes')),
        contentType: 'audio/mpeg',
      }),
    };
    const { service } = buildService({ prisma, twilio, storage });

    const media = await service.getRecordingMedia(
      { userId: 'u1', role: UserRole.OWNER },
      'pn1',
      'c1',
      'rec1',
    );

    expect(storage.get).toHaveBeenCalledWith('recordings/2026/10/CA1/RE1.mp3');
    expect(media.filename).toBe('RE1.mp3');
  });
});

describe('CallsService.getVoicemailMedia', () => {
  it('fetches completed voicemail media through Twilio', async () => {
    const prisma = {
      callRecording: {
        findUnique: vi.fn().mockResolvedValue({
          id: 'rec1',
          twilioRecordingSid: 'RE1',
          twilioCallSid: 'CA1',
          source: 'voicemail',
          status: RecordingStatus.COMPLETED,
          call: {
            id: 'c1',
            phoneNumberId: 'pn1',
            fromE164: '+15551111111',
            toE164: '+15552222222',
            phoneNumber: {
              id: 'pn1',
              phoneNumberE164: '+15552222222',
              friendlyName: 'Main line',
            },
          },
        }),
      },
    };
    const twilio = {
      client: { calls: vi.fn() },
      fetchRecordingMedia: vi.fn().mockResolvedValue({
        stream: Readable.from(Buffer.from('mp3-bytes')),
        contentType: 'audio/mpeg',
      }),
    };
    const { service } = buildService({ prisma, twilio });

    const media = await service.getVoicemailMedia('rec1');

    expect(twilio.fetchRecordingMedia).toHaveBeenCalledWith('RE1');
    expect(media.filename).toBe('RE1.mp3');
    expect(media.stream).toBeInstanceOf(Readable);
  });

  it('does not expose normal call recordings through voicemail media', async () => {
    const prisma = {
      callRecording: {
        findUnique: vi.fn().mockResolvedValue({
          id: 'rec1',
          source: 'DialVerb',
          status: RecordingStatus.COMPLETED,
          call: {
            id: 'c1',
            phoneNumberId: 'pn1',
            fromE164: '+15551111111',
            toE164: '+15552222222',
            phoneNumber: {
              id: 'pn1',
              phoneNumberE164: '+15552222222',
              friendlyName: 'Main line',
            },
          },
        }),
      },
    };
    const { service } = buildService({ prisma });

    await expect(service.getVoicemailMedia('rec1')).rejects.toBeInstanceOf(NotFoundException);
  });
});

describe('calls.mapper cursor codec', () => {
  it('round-trips encode/decode', () => {
    const ts = new Date('2026-05-19T12:34:56.789Z');
    const cursor = encodeCursor(ts, 'abc');
    expect(decodeCursor(cursor)).toEqual({ t: ts.toISOString(), id: 'abc' });
  });

  it('returns null for malformed cursor', () => {
    expect(decodeCursor('!!!not-base64!!!')).toBeNull();
  });
});
