import { describe, expect, it, vi } from 'vitest';

import { PstnCallsService } from './pstn-calls.service';
import { PstnNumbersService } from './pstn-numbers.service';

/**
 * Provider isolation and number-inventory behaviour.
 *
 * The isolation tests are the security ones: a VoIP.ms caller must not be able to
 * read, hang up or hold a Telnyx call, and a sync must never delete or steal a
 * number. Everything is asserted through the service's own Prisma calls, so a
 * future "helpful" default that widens a query fails here.
 */

function numbersService(prisma: unknown) {
  return new PstnNumbersService(
    prisma as never,
    { log: vi.fn().mockResolvedValue(undefined) } as never,
    { emitToUser: vi.fn() } as never,
  );
}

function callsService(prisma: unknown, calls: unknown = { hangup: vi.fn(), hold: vi.fn() }) {
  return {
    service: new PstnCallsService(
      prisma as never,
      { prepare: vi.fn() } as never,
      calls as never,
      { require: vi.fn() } as never,
      { enabled: () => true, allowInternational: () => false, permittedCountryCodes: [] } as never,
    ),
    calls,
  };
}

describe('PstnCallsService provider isolation', () => {
  it('looks a call up by provider as well as id, so another provider reads as not found', async () => {
    const findFirst = vi.fn().mockResolvedValue(null);
    const { service } = callsService({ softphoneCall: { findFirst } });

    await expect(service.get('user-1', 'VOIPMS', 'call-from-telnyx')).rejects.toThrow(
      /Call not found/,
    );
    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'call-from-telnyx', userId: 'user-1', provider: 'VOIPMS' },
      }),
    );
  });

  it('refuses to hang up a call it does not own, and never enqueues the command', async () => {
    const findFirst = vi.fn().mockResolvedValue(null);
    const hangup = vi.fn();
    const { service } = callsService({ softphoneCall: { findFirst } }, { hangup, hold: vi.fn() });

    await expect(service.hangup('user-1', 'TELNYX', 'foreign-call')).rejects.toThrow();
    expect(hangup).not.toHaveBeenCalled();
  });

  it('delegates a hangup for its own provider exactly once', async () => {
    const findFirst = vi.fn().mockResolvedValue({
      id: 'call-1',
      provider: 'TELNYX',
      status: 'ANSWERED',
    });
    const hangup = vi.fn().mockResolvedValue({ queued: true });
    const { service } = callsService({ softphoneCall: { findFirst } }, { hangup, hold: vi.fn() });

    await expect(service.hangup('user-1', 'TELNYX', 'call-1')).resolves.toEqual({ queued: true });
    expect(hangup).toHaveBeenCalledWith('user-1', 'call-1');
  });

  it('treats a hangup on an already-finished call as a no-op', async () => {
    const findFirst = vi.fn().mockResolvedValue({
      id: 'call-1',
      provider: 'TELNYX',
      status: 'COMPLETED',
    });
    const hangup = vi.fn();
    const { service } = callsService({ softphoneCall: { findFirst } }, { hangup, hold: vi.fn() });

    await expect(service.hangup('user-1', 'TELNYX', 'call-1')).resolves.toEqual({ queued: true });
    expect(hangup).not.toHaveBeenCalled();
  });

  it('lists only rows for its own provider and its own user', async () => {
    const findMany = vi.fn().mockResolvedValue([]);
    const { service } = callsService({
      softphoneCall: { findMany },
      softphoneRecording: { findMany: vi.fn() },
    });

    await service.list('user-1', 'VOIPMS', { limit: 10 });
    expect(findMany.mock.calls[0]![0].where).toMatchObject({
      userId: 'user-1',
      provider: 'VOIPMS',
    });
  });
});

describe('PstnNumbersService.applySync', () => {
  function prismaWith(existing: unknown[] = [], create = vi.fn(), update = vi.fn()) {
    return {
      softphoneNumber: {
        findFirst: vi.fn().mockResolvedValue(existing[0] ?? null),
        create,
        update,
        count: vi.fn().mockResolvedValue(existing.length),
      },
    };
  }

  it('creates an unknown DID and assigns it to the account that synced it', async () => {
    const create = vi.fn().mockResolvedValue({});
    const service = numbersService(prismaWith([], create));

    const result = await service.applySync({
      provider: 'VOIPMS',
      ownerUserId: 'user-1',
      rows: [
        { providerNumberId: '12345', e164: '+15304419961', voice: true, sms: true, mms: false },
      ],
    });

    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0]![0].data).toMatchObject({
      provider: 'VOIPMS',
      providerNumberId: '12345',
      phoneNumberE164: '+15304419961',
      userId: 'user-1',
      capabilitiesSms: true,
    });
    expect(result).toMatchObject({ created: 1, updated: 0, skipped: false });
  });

  it('updates an existing DID instead of duplicating it, and keeps its owner', async () => {
    const create = vi.fn();
    const update = vi.fn().mockResolvedValue({});
    const service = numbersService(
      prismaWith(
        [
          {
            id: 'num-1',
            provider: 'VOIPMS',
            userId: 'someone-else',
            phoneNumberE164: '+15304419961',
          },
        ],
        create,
        update,
      ),
    );

    const result = await service.applySync({
      provider: 'VOIPMS',
      ownerUserId: 'user-1',
      rows: [{ providerNumberId: '12345', e164: '+15304419961', voice: true, sms: false }],
    });

    expect(create).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledTimes(1);
    expect(update.mock.calls[0]![0].data.userId).toBe('someone-else');
    expect(result).toMatchObject({ created: 0, updated: 1 });
  });

  it('leaves a DID that belongs to another provider completely untouched', async () => {
    const create = vi.fn();
    const update = vi.fn();
    const service = numbersService(
      prismaWith(
        [{ id: 'num-1', provider: 'TELNYX', userId: null, phoneNumberE164: '+15304419961' }],
        create,
        update,
      ),
    );

    const result = await service.applySync({
      provider: 'VOIPMS',
      ownerUserId: 'user-1',
      rows: [{ providerNumberId: '12345', e164: '+15304419961' }],
    });

    expect(create).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(result).toMatchObject({ created: 0, updated: 0 });
  });

  it('skips rows it cannot key rather than guessing', async () => {
    const create = vi.fn();
    const service = numbersService(prismaWith([], create));

    const result = await service.applySync({
      provider: 'TELNYX',
      ownerUserId: 'user-1',
      rows: [
        { providerNumberId: '', e164: '+15304419961' },
        { providerNumberId: 'pn-1', e164: 'not-a-number' },
      ],
    });

    expect(create).not.toHaveBeenCalled();
    expect(result.discovered).toBe(2);
    expect(result.created).toBe(0);
  });

  it('reports a sync that could not run as skipped rather than throwing', () => {
    const service = numbersService(prismaWith());
    const result = service.skipped('VOIPMS', 'IP address not allow-listed');
    expect(result).toMatchObject({
      skipped: true,
      reason: 'IP address not allow-listed',
      created: 0,
    });
  });
});
