import { randomUUID } from 'node:crypto';

import { beforeEach, describe, expect, it } from 'vitest';

import {
  buildSignalwireServices,
  seedSignalwireUser,
  signalwireTestEnv,
  type SignalwireTestServices,
} from './testing/signalwire-test-kit';

const DEST = '+13125550123';

describe('SignalWire call intents', () => {
  let s: SignalwireTestServices;
  let seed: Awaited<ReturnType<typeof seedSignalwireUser>>;

  beforeEach(async () => {
    s = buildSignalwireServices();
    seed = await seedSignalwireUser(s);
  });

  const switchCall = (
    intentId: string,
    overrides: Partial<{ sipUsername: string; destination: string; fsCallUuid: string }> = {},
  ) =>
    s.intents.authorizeSwitchCall({
      intentId,
      sipUsername: seed.credential.username,
      destination: DEST,
      fsCallUuid: randomUUID(),
      ...overrides,
    });

  it('authorizes exactly the prepared destination with the database caller ID', async () => {
    const intent = await s.intents.prepare(seed.principal, {
      deviceId: seed.deviceId,
      destination: '(312) 555-0123',
    });
    expect(intent.destinationE164).toBe(DEST);
    expect(intent.callerIdE164).toBe('+12025550147');
    expect(intent.sipTarget).toBe(`sip:${DEST}@sip-signalwire.example.test`);

    const decision = await switchCall(intent.intentId);
    expect(decision).toMatchObject({
      ok: true,
      kind: 'pstn',
      gatewayName: 'sw_verified_main',
      callerIdE164: '+12025550147',
    });
    const call = s.prisma.table('signalwireCall')[0];
    expect(call.status).toBe('AUTHORIZED');
    expect(call.destinationE164).toBe(DEST);
  });

  it('refuses emergency, international and premium destinations before minting anything', async () => {
    for (const destination of [
      '911',
      '+1 911',
      '933',
      '112',
      '+44 20 7183 8750',
      '011442071838750',
      '+1 900 555 0123',
      '*67 312 555 0123',
    ]) {
      await expect(
        s.intents.prepare(seed.principal, { deviceId: seed.deviceId, destination }),
      ).rejects.toThrow();
    }
    expect(s.prisma.table('signalwireCallIntent')).toHaveLength(0);
  });

  it('refuses a replayed intent (second INVITE, new switch call)', async () => {
    const intent = await s.intents.prepare(seed.principal, {
      deviceId: seed.deviceId,
      destination: DEST,
    });
    expect((await switchCall(intent.intentId)).ok).toBe(true);
    expect(await switchCall(intent.intentId)).toEqual({ ok: false, reason: 'intent_reused' });
  });

  it('answers a re-lookup for the same switch call idempotently', async () => {
    const intent = await s.intents.prepare(seed.principal, {
      deviceId: seed.deviceId,
      destination: DEST,
    });
    const uuid = randomUUID();
    const first = await switchCall(intent.intentId, { fsCallUuid: uuid });
    const again = await switchCall(intent.intentId, { fsCallUuid: uuid });
    expect(first.ok && again.ok && first.callId === again.callId).toBe(true);
    expect(s.prisma.table('signalwireCall')).toHaveLength(1);
  });

  it('lets exactly one of two racing INVITEs win', async () => {
    const intent = await s.intents.prepare(seed.principal, {
      deviceId: seed.deviceId,
      destination: DEST,
    });
    const results = await Promise.all([
      switchCall(intent.intentId),
      switchCall(intent.intentId),
      switchCall(intent.intentId),
    ]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(s.prisma.table('signalwireCall')).toHaveLength(1);
  });

  it('refuses a destination modified after authorization', async () => {
    const intent = await s.intents.prepare(seed.principal, {
      deviceId: seed.deviceId,
      destination: DEST,
    });
    expect(await switchCall(intent.intentId, { destination: '+14155552671' })).toEqual({
      ok: false,
      reason: 'modified_destination',
    });
    expect(await switchCall(intent.intentId, { destination: '911' })).toEqual({
      ok: false,
      reason: 'destination_not_permitted',
    });
  });

  it('refuses an intent presented by another device or an unknown credential', async () => {
    const intent = await s.intents.prepare(seed.principal, {
      deviceId: seed.deviceId,
      destination: DEST,
    });
    const otherDevice = randomUUID();
    await s.devices.enroll(seed.principal, { id: otherDevice });
    const other = await s.devices.issueCredential(seed.principal, otherDevice);
    expect(await switchCall(intent.intentId, { sipUsername: other.username })).toEqual({
      ok: false,
      reason: 'wrong_device',
    });
    expect(await switchCall(intent.intentId, { sipUsername: 'sw_AAAAAAAAAAAAAAAAAAAA' })).toEqual({
      ok: false,
      reason: 'unknown_or_revoked_credential',
    });
  });

  it("refuses an intent presented by another user's device", async () => {
    const intent = await s.intents.prepare(seed.principal, {
      deviceId: seed.deviceId,
      destination: DEST,
    });
    const otherUser = randomUUID();
    s.prisma
      .table('user')
      .push({ id: otherUser, email: 'm@example.test', role: 'OPERATOR', disabledAt: null });
    s.prisma.table('signalwireAccess').push({ userId: otherUser, enabled: true });
    const p = { id: otherUser, email: 'm@example.test', role: 'OPERATOR' };
    const dev = randomUUID();
    await s.devices.enroll(p, { id: dev });
    const cred = await s.devices.issueCredential(p, dev);
    expect(await switchCall(intent.intentId, { sipUsername: cred.username })).toEqual({
      ok: false,
      reason: 'wrong_user',
    });
  });

  it('refuses an expired intent', async () => {
    const intent = await s.intents.prepare(seed.principal, {
      deviceId: seed.deviceId,
      destination: DEST,
    });
    s.prisma.table('signalwireCallIntent')[0].expiresAt = new Date(Date.now() - 1000);
    expect(await switchCall(intent.intentId)).toEqual({ ok: false, reason: 'intent_expired' });
  });

  it('supersedes an older unused intent on the same device', async () => {
    const first = await s.intents.prepare(seed.principal, {
      deviceId: seed.deviceId,
      destination: DEST,
    });
    await s.intents.prepare(seed.principal, {
      deviceId: seed.deviceId,
      destination: '+14155552671',
    });
    expect(await switchCall(first.intentId)).toEqual({ ok: false, reason: 'intent_expired' });
  });

  it('refuses after the credential is revoked or the grant is withdrawn', async () => {
    const intent = await s.intents.prepare(seed.principal, {
      deviceId: seed.deviceId,
      destination: DEST,
    });
    s.prisma.table('signalwireAccess')[0].enabled = false;
    expect(await switchCall(intent.intentId)).toEqual({
      ok: false,
      reason: 'account_not_permitted',
    });
    s.prisma.table('signalwireAccess')[0].enabled = true;
    await s.devices.revoke(seed.principal, seed.deviceId);
    expect(await switchCall(intent.intentId)).toEqual({
      ok: false,
      reason: 'unknown_or_revoked_credential',
    });
  });

  it('refuses suppressed numbers, including the shared do-not-call list (read-only)', async () => {
    s.prisma.table('doNotCallNumber').push({ e164: DEST, source: 'test', createdAt: new Date() });
    await expect(
      s.intents.prepare(seed.principal, { deviceId: seed.deviceId, destination: DEST }),
    ).rejects.toThrow(/do-not-call/);
    const s2 = buildSignalwireServices();
    const seed2 = await seedSignalwireUser(s2);
    s2.prisma
      .table('signalwireSuppression')
      .push({ id: randomUUID(), e164: DEST, reason: 'opt-out', createdAt: new Date() });
    await expect(
      s2.intents.prepare(seed2.principal, { deviceId: seed2.deviceId, destination: DEST }),
    ).rejects.toThrow(/do-not-call/);
  });

  it('refuses a caller ID without a gateway or not confirmed with SignalWire', async () => {
    s.prisma.table('signalwireCallerId')[0].verifiedAt = null;
    await expect(
      s.intents.prepare(seed.principal, { deviceId: seed.deviceId, destination: DEST }),
    ).rejects.toThrow(/caller ID/);
  });

  it('refuses at the switch when the caller ID was deactivated after prepare', async () => {
    const intent = await s.intents.prepare(seed.principal, {
      deviceId: seed.deviceId,
      destination: DEST,
    });
    s.prisma.table('signalwireCallerId')[0].active = false;
    expect(await switchCall(intent.intentId)).toEqual({
      ok: false,
      reason: 'caller_id_not_authorized',
    });
  });

  it('enforces the per-user concurrency limit', async () => {
    const intent = await s.intents.prepare(seed.principal, {
      deviceId: seed.deviceId,
      destination: DEST,
    });
    await switchCall(intent.intentId);
    await expect(
      s.intents.prepare(seed.principal, { deviceId: seed.deviceId, destination: DEST }),
    ).rejects.toThrow(/in progress/);
  });

  it('pauses calling after repeated failures', async () => {
    for (let i = 0; i < 5; i += 1) {
      s.prisma.table('signalwireCall').push({
        id: randomUUID(),
        fsCallUuid: randomUUID(),
        userId: seed.userId,
        status: 'FAILED',
        createdAt: new Date(),
        direction: 'OUTBOUND',
      });
    }
    await expect(
      s.intents.prepare(seed.principal, { deviceId: seed.deviceId, destination: DEST }),
    ).rejects.toThrow(/paused/);
  });

  it('authorizes the echo test only to the echo extension, without a carrier', async () => {
    const intent = await s.intents.prepare(seed.principal, {
      deviceId: seed.deviceId,
      kind: 'echo',
    });
    expect(intent.sipTarget).toBe('sip:9196@sip-signalwire.example.test');
    expect(intent.destinationE164).toBeNull();
    expect(await switchCall(intent.intentId, { destination: DEST })).toEqual({
      ok: false,
      reason: 'modified_destination',
    });
    const decision = await switchCall(intent.intentId, { destination: '9196' });
    expect(decision).toMatchObject({ ok: true, kind: 'echo', gatewayName: null });
  });

  it('refuses everything while the platform switch is off', async () => {
    const off = buildSignalwireServices(
      signalwireTestEnv({ SIGNALWIRE_PLATFORM_ENABLED: 'false' }),
    );
    expect(
      await off.intents.authorizeSwitchCall({
        intentId: randomUUID(),
        sipUsername: 'sw_AAAAAAAAAAAAAAAAAAAA',
        destination: DEST,
        fsCallUuid: randomUUID(),
      }),
    ).toEqual({ ok: false, reason: 'platform_disabled' });
  });

  it('never stores a SIP password, only the A1 hash', async () => {
    const row = s.prisma
      .table('signalwireSipCredential')
      .find((c) => c.username === seed.credential.username)!;
    expect(JSON.stringify(row)).not.toContain(seed.credential.password);
    expect(row.a1Hash).toMatch(/^[0-9a-f]{32}$/);
  });

  it('rotates: issuing a new credential revokes the previous one', async () => {
    const next = await s.devices.issueCredential(seed.principal, seed.deviceId);
    expect(
      await s.devices.findDirectoryUser(seed.credential.username, 'sip-signalwire.example.test'),
    ).toBeNull();
    expect(
      await s.devices.findDirectoryUser(next.username, 'sip-signalwire.example.test'),
    ).not.toBeNull();
    expect(await s.devices.findDirectoryUser(next.username, 'other.example.test')).toBeNull();
  });
});
