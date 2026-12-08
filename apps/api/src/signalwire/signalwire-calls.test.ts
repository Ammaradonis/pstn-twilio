import { randomUUID } from 'node:crypto';

import { beforeEach, describe, expect, it } from 'vitest';

import { parseSignalwireCdr } from './signalwire-cdr';
import { SignalwireMaintenanceService } from './signalwire-maintenance.service';
import {
  buildSignalwireServices,
  seedSignalwireUser,
  type SignalwireTestServices,
} from './testing/signalwire-test-kit';

const DEST = '+13125550123';

async function authorizedCall(
  s: SignalwireTestServices,
  seed: Awaited<ReturnType<typeof seedSignalwireUser>>,
) {
  const intent = await s.intents.prepare(seed.principal, {
    deviceId: seed.deviceId,
    destination: DEST,
  });
  const fsCallUuid = randomUUID();
  const decision = await s.intents.authorizeSwitchCall({
    intentId: intent.intentId,
    sipUsername: seed.credential.username,
    destination: DEST,
    fsCallUuid,
  });
  if (!decision.ok) throw new Error(decision.reason);
  return { intent, fsCallUuid, callId: decision.callId };
}

function aLegCdr(
  uuid: string,
  callId: string,
  answered: boolean,
  extra: Record<string, string> = {},
) {
  const raw = {
    variables: {
      uuid,
      direction: 'inbound',
      signalwire_call_id: callId,
      start_epoch: '1765195200',
      answer_epoch: answered ? '1765195205' : '0',
      end_epoch: '1765195265',
      duration: '65',
      billsec: answered ? '60' : '0',
      hangup_cause: answered ? 'NORMAL_CLEARING' : 'NO_ANSWER',
      read_codec: 'opus',
      ...extra,
    },
  };
  return { raw, parsed: parseSignalwireCdr(raw)! };
}

describe('SignalWire call ledger', () => {
  let s: SignalwireTestServices;
  let seed: Awaited<ReturnType<typeof seedSignalwireUser>>;

  beforeEach(async () => {
    s = buildSignalwireServices();
    seed = await seedSignalwireUser(s);
  });

  const row = (id: string) => s.prisma.table('signalwireCall').find((c) => c.id === id)!;

  it('moves forward through device reports and ends COMPLETED on the CDR', async () => {
    const { intent, callId, fsCallUuid } = await authorizedCall(s, seed);
    for (const event of ['invite_sent', 'ringing', 'early_media', 'answered'] as const) {
      await s.calls.deviceReport(seed.principal, {
        intentId: intent.intentId,
        deviceId: seed.deviceId,
        event,
      });
    }
    expect(row(callId).status).toBe('IN_PROGRESS');
    expect(row(callId).earlyMediaAt).not.toBeNull();
    const { raw, parsed } = aLegCdr(fsCallUuid, callId, true);
    expect(await s.calls.applyCdr(parsed, raw)).toMatchObject({ duplicate: false, applied: true });
    expect(row(callId)).toMatchObject({
      status: 'COMPLETED',
      statusSource: 'CDR',
      billableSeconds: 60,
      durationSeconds: 65,
    });
  });

  it('applies a CDR exactly once, even when it is delivered again', async () => {
    const { callId, fsCallUuid } = await authorizedCall(s, seed);
    const { raw, parsed } = aLegCdr(fsCallUuid, callId, true);
    await s.calls.applyCdr(parsed, raw);
    // A redelivery after Redis lost the hint still hits the unique ledger key.
    s.redis.store.clear();
    expect(await s.calls.applyCdr(parsed, raw)).toEqual({ duplicate: true, applied: false });
    expect(
      s.prisma.table('signalwireCallEvent').filter((e) => e.eventType === 'cdr.a'),
    ).toHaveLength(1);
  });

  it('lets a CDR correct a terminal status a device reported', async () => {
    const { intent, callId, fsCallUuid } = await authorizedCall(s, seed);
    await s.calls.deviceReport(seed.principal, {
      intentId: intent.intentId,
      deviceId: seed.deviceId,
      event: 'answered',
    });
    await s.calls.deviceReport(seed.principal, {
      intentId: intent.intentId,
      deviceId: seed.deviceId,
      event: 'failed',
      sipCode: 408,
    });
    // An answered call that then fails ended as an answered call: COMPLETED, never FAILED.
    expect(row(callId)).toMatchObject({ status: 'COMPLETED', statusSource: 'DEVICE' });
    expect(row(callId).answeredAt).not.toBeNull();
    const { raw, parsed } = aLegCdr(fsCallUuid, callId, true);
    await s.calls.applyCdr(parsed, raw);
    expect(row(callId).statusSource).toBe('CDR');
  });

  it('does not let a late device report undo the CDR', async () => {
    const { intent, callId, fsCallUuid } = await authorizedCall(s, seed);
    const { raw, parsed } = aLegCdr(fsCallUuid, callId, false, {
      sip_invite_failure_status: '486',
    });
    await s.calls.applyCdr(parsed, raw);
    const before = { ...row(callId) };
    await s.calls.deviceReport(seed.principal, {
      intentId: intent.intentId,
      deviceId: seed.deviceId,
      event: 'answered',
    });
    await s.calls.deviceReport(seed.principal, {
      intentId: intent.intentId,
      deviceId: seed.deviceId,
      event: 'ringing',
    });
    expect(row(callId).status).toBe(before.status);
    expect(row(callId).answeredAt).toBeNull();
  });

  it('treats early media as early media, never as an answer', async () => {
    const { intent, callId } = await authorizedCall(s, seed);
    await s.calls.deviceReport(seed.principal, {
      intentId: intent.intentId,
      deviceId: seed.deviceId,
      event: 'early_media',
    });
    expect(row(callId).status).toBe('EARLY_MEDIA');
    expect(row(callId).answeredAt).toBeNull();
    await s.calls.deviceReport(seed.principal, {
      intentId: intent.intentId,
      deviceId: seed.deviceId,
      event: 'ended',
    });
    expect(row(callId).status).toBe('CANCELED');
  });

  it("records the carrier's SIP failure from the B-leg CDR", async () => {
    const { callId, fsCallUuid } = await authorizedCall(s, seed);
    const bRaw = {
      variables: {
        uuid: randomUUID(),
        direction: 'outbound',
        signalwire_call_id: callId,
        originating_leg_uuid: fsCallUuid,
        sip_invite_failure_status: '403',
        sip_invite_failure_phrase: 'Caller ID not allowed',
        billsec: '0',
        read_codec: 'PCMU',
        sip_gateway_name: 'sw_verified_main',
      },
    };
    await s.calls.applyCdr(parseSignalwireCdr(bRaw)!, bRaw);
    const { raw, parsed } = aLegCdr(fsCallUuid, callId, false, { hangup_cause: 'CALL_REJECTED' });
    await s.calls.applyCdr(parsed, raw);
    expect(row(callId)).toMatchObject({
      sipResponseCode: 403,
      codecCarrier: 'PCMU',
      outcomeCategory: 'caller_id_rejected',
    });
  });

  it('keeps a CDR for an unknown call in the ledger without inventing a call', async () => {
    const { raw, parsed } = aLegCdr(randomUUID(), randomUUID(), false);
    expect(await s.calls.applyCdr(parsed, raw)).toMatchObject({
      applied: false,
      reason: 'unknown_call',
    });
    expect(s.prisma.table('signalwireCall')).toHaveLength(0);
    expect(s.prisma.table('signalwireCallEvent')).toHaveLength(1);
  });

  it("does not accept reports about another user's call", async () => {
    const { intent } = await authorizedCall(s, seed);
    const stranger = { id: randomUUID(), email: 's@example.test', role: 'OPERATOR' };
    await expect(
      s.calls.deviceReport(stranger, {
        intentId: intent.intentId,
        deviceId: seed.deviceId,
        event: 'answered',
      }),
    ).rejects.toThrow(/Unknown call/);
    await expect(s.calls.get(stranger.id, s.prisma.table('signalwireCall')[0].id)).rejects.toThrow(
      /Unknown call/,
    );
  });

  it('queues one hangup command for the switch, not one per click', async () => {
    const { callId } = await authorizedCall(s, seed);
    await s.calls.requestHangup(seed.principal, callId);
    await s.calls.requestHangup(seed.principal, callId);
    expect(s.prisma.table('signalwireFsCommand').filter((c) => c.kind === 'hangup')).toHaveLength(
      1,
    );
  });

  it('watchdog ends a ghost call and a later CDR still wins', async () => {
    const { callId, fsCallUuid } = await authorizedCall(s, seed);
    row(callId).createdAt = new Date(Date.now() - 10 * 60_000);
    const maintenance = new SignalwireMaintenanceService(
      s.db,
      s.redis as never,
      s.config,
      s.calls,
      s.status,
    );
    expect(await maintenance.sweepGhostCalls(new Date())).toBe(1);
    expect(row(callId)).toMatchObject({ status: 'FAILED', statusSource: 'WATCHDOG' });
    expect(
      s.prisma
        .table('signalwireFsCommand')
        .some((c) => c.kind === 'hangup' && c.fsCallUuid === fsCallUuid),
    ).toBe(true);
    const { raw, parsed } = aLegCdr(fsCallUuid, callId, false, {
      hangup_cause: 'ORIGINATOR_CANCEL',
    });
    await s.calls.applyCdr(parsed, raw);
    expect(row(callId)).toMatchObject({ status: 'CANCELED', statusSource: 'CDR' });
  });

  it('flags an ended call whose CDR never arrived', async () => {
    const { intent, callId } = await authorizedCall(s, seed);
    await s.calls.deviceReport(seed.principal, {
      intentId: intent.intentId,
      deviceId: seed.deviceId,
      event: 'ended',
    });
    row(callId).endedAt = new Date(Date.now() - 20 * 60_000);
    const maintenance = new SignalwireMaintenanceService(
      s.db,
      s.redis as never,
      s.config,
      s.calls,
      s.status,
    );
    expect(await maintenance.flagMissingCdrs(new Date())).toBe(1);
    expect(row(callId).reconciliationStatus).toBe('CDR_MISSING');
  });
});
