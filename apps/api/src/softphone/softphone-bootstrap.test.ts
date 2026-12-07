import { describe, expect, it, vi } from 'vitest';

import { SoftphoneDevicesService } from './softphone-devices.service';

/**
 * `bootstrap` separates "this device may register" from "this account may place a call".
 * Registration and an echo test need neither a phone number nor the call-event bridge;
 * gating them on either made a fresh install impossible to test end to end before a DID
 * was bought.
 */

const NUMBER_ROW = {
  id: '11111111-1111-4111-8111-111111111111',
  phoneNumberE164: '+15555550100',
  friendlyName: 'Main',
  countryCode: 'US',
  capabilitiesVoice: true,
  capabilitiesSms: false,
  e911Enabled: false,
  stirShakenEnabled: false,
  recordingPolicy: 'off',
  inboundEnabled: true,
  outboundEnabled: true,
  active: true,
};

function build(options: {
  enabled?: boolean;
  wssUrl?: string | null;
  bridgeReady?: boolean;
  numbers?: (typeof NUMBER_ROW)[];
  softphoneAccess?: boolean;
}) {
  const prisma = {
    softphoneNumber: { findMany: vi.fn(async () => options.numbers ?? []) },
    user: { findUnique: vi.fn(async () => ({ softphoneAccess: options.softphoneAccess ?? true })) },
  };
  const config = {
    env: {
      enabled: options.enabled ?? true,
      wssUrl: options.wssUrl === undefined ? 'wss://sip.example.test:7443' : options.wssUrl,
    },
    bridgeReady: options.bridgeReady ?? true,
  };
  const service = new SoftphoneDevicesService(
    prisma as never,
    config as never,
    {} as never,
    {} as never,
  );
  vi.spyOn(service, 'getSettings').mockResolvedValue({} as never);
  vi.spyOn(service, 'listDevices').mockResolvedValue([]);
  return service;
}

describe('bootstrap readiness', () => {
  it('is fully ready with a number, the bridge and access', async () => {
    const result = await build({ numbers: [NUMBER_ROW] }).bootstrap('user-1');
    expect(result.ready).toBe(true);
    expect(result.registrationReady).toBe(true);
    expect(result.blockedBy).toEqual([]);
  });

  it('lets a device register before the account owns a number', async () => {
    const result = await build({ numbers: [] }).bootstrap('user-1');
    expect(result.ready).toBe(false);
    expect(result.registrationReady).toBe(true);
    expect(result.blockedBy).toEqual(['No phone number is owned by this account yet.']);
  });

  it('lets a device register while the call-event bridge is not configured', async () => {
    const result = await build({ numbers: [NUMBER_ROW], bridgeReady: false }).bootstrap('user-1');
    expect(result.ready).toBe(false);
    expect(result.registrationReady).toBe(true);
  });

  it.each([
    ['the server is disabled', { enabled: false }, 'SOFTPHONE_ENABLED'],
    ['there is no WSS URL', { wssUrl: null }, 'SOFTPHONE_WSS_URL'],
    ['the account lacks softphone access', { softphoneAccess: false }, 'softphone access'],
  ])('blocks registration when %s', async (_label, options, reason) => {
    const result = await build({ numbers: [NUMBER_ROW], ...options }).bootstrap('user-1');
    expect(result.ready).toBe(false);
    expect(result.registrationReady).toBe(false);
    expect(result.blockedBy.join(' ')).toContain(reason);
  });
});
