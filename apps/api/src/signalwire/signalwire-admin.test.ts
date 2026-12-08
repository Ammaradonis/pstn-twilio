import { randomUUID } from 'node:crypto';

import { BadRequestException, ConflictException } from '@nestjs/common';
import { describe, expect, it } from 'vitest';

import { SignalwireAdminService } from './signalwire-admin.service';
import type { SignalwireRestClient } from './signalwire-rest.client';
import { buildSignalwireServices } from './testing/signalwire-test-kit';

/**
 * Caller-ID registration. The caller ID may be any E.164 number SignalWire lists as purchased
 * or verified in the space (the owner's verified caller ID is a non-US mobile); only the
 * DESTINATION of a call is limited to US/Canada, which dial-policy and the bridge XML enforce.
 */
function setup(listed: { number: string; verified: boolean }[]) {
  const s = buildSignalwireServices();
  const rest = {
    confirmCallerId: async (e164: string) => {
      const match = listed.find((entry) => entry.number === e164 && entry.verified);
      return match ? { kind: 'VERIFIED' as const, resourceId: randomUUID() } : null;
    },
  } as unknown as SignalwireRestClient;
  const admin = new SignalwireAdminService(s.db, rest, s.audit);
  const ownerId = randomUUID();
  s.prisma
    .table('user')
    .push({ id: ownerId, email: 'owner@example.test', role: 'OWNER', disabledAt: null });
  const owner = { id: ownerId, email: 'owner@example.test', role: 'OWNER' };
  return { s, admin, owner };
}

describe('SignalwireAdminService.createCallerId', () => {
  it('registers a non-US verified caller ID that SignalWire confirms', async () => {
    const { admin, owner } = setup([{ number: '+436641234041', verified: true }]);
    const dto = await admin.createCallerId(owner, {
      e164: '+436641234041',
      gatewayName: 'sw_main',
    });
    expect(dto.e164).toBe('+436641234041');
  });

  it('still registers a US number SignalWire confirms', async () => {
    const { admin, owner } = setup([{ number: '+12025550147', verified: true }]);
    await expect(admin.createCallerId(owner, { e164: '+12025550147' })).resolves.toMatchObject({
      e164: '+12025550147',
    });
  });

  it('refuses a number SignalWire does not list, whatever its country', async () => {
    const { admin, owner } = setup([]);
    await expect(admin.createCallerId(owner, { e164: '+436641234041' })).rejects.toBeInstanceOf(
      ConflictException,
    );
  });

  it('refuses anything that is not E.164', async () => {
    const { admin, owner } = setup([{ number: '+436641234041', verified: true }]);
    for (const bad of [
      '06641234041',
      '+0123456789',
      '+43',
      '+43 664 1234041',
      '911',
      '+1234567890123456',
    ]) {
      await expect(admin.createCallerId(owner, { e164: bad })).rejects.toBeInstanceOf(
        BadRequestException,
      );
    }
  });
});
