import { HTTP_CODE_METADATA } from '@nestjs/common/constants';
import { describe, expect, it, vi } from 'vitest';

import {
  SOFTPHONE_CONTEXT,
  SoftphoneDialplanController,
  authorizedExtensionXml,
} from './softphone-dialplan.controller';
import { SoftphoneIntentsService } from './softphone-intents.service';
import type { SwitchAuthorization } from './softphone-intents.service';

/**
 * Outbound authorization at the switch: the `mod_xml_curl` dialplan binding.
 *
 * The property under test is that NOTHING reaches the carrier unless a fresh, unused intent
 * minted for this exact device and this exact number is presented by a digest-authenticated
 * SIP user, and that the caller ID always comes from the intent, never from the device.
 */

const INTENT_ID = '0b9f6a52-3c1d-4e8f-9a7b-1c2d3e4f5a6b';
const CALL_UUID = '5e7c1a2b-9d8e-4f60-8a1b-2c3d4e5f6a7b';
const SIP_USER = `sp_${'A'.repeat(16)}`;
const DEVICE_ID = 'device-0001';
const USER_ID = 'user-1';
const NUMBER_ID = 'number-1';
const CALLER_ID = '+13105550100';
const DESTINATION = '+12125550199';

const AUTHORIZED: Extract<SwitchAuthorization, { ok: true }> = {
  ok: true,
  intentId: INTENT_ID,
  userId: USER_ID,
  deviceId: DEVICE_ID,
  callerIdE164: CALLER_ID,
  destinationE164: DESTINATION,
  recordCall: false,
  // The provider that owns the number. `BULKVS` is the pre-existing behaviour, and
  // this fixture pins that its XML is unchanged byte for byte.
  provider: 'BULKVS',
};

function lookupBody(overrides: Record<string, string | undefined> = {}) {
  return {
    section: 'dialplan',
    'Hunt-Context': SOFTPHONE_CONTEXT,
    'Hunt-Destination-Number': '12125550199',
    'Caller-Context': SOFTPHONE_CONTEXT,
    'Caller-Destination-Number': '12125550199',
    'Unique-ID': CALL_UUID,
    variable_sip_auth_username: SIP_USER,
    'variable_sip_h_X-Softphone-Intent': INTENT_ID,
    ...overrides,
  };
}

function controllerWith(result: SwitchAuthorization | Error) {
  const intents = {
    authorizeSwitchCall: vi.fn(async () => {
      if (result instanceof Error) throw result;
      return result;
    }),
  };
  return { controller: new SoftphoneDialplanController(intents as never), intents };
}

const isNotFound = (xml: string) =>
  xml.includes('<document type="freeswitch/xml">') && xml.includes('<result status="not found"/>');

describe('SoftphoneDialplanController', () => {
  it('answers with HTTP 200, the only status mod_xml_curl accepts', () => {
    expect(
      Reflect.getMetadata(HTTP_CODE_METADATA, SoftphoneDialplanController.prototype.lookup),
    ).toBe(200);
  });

  it('ignores lookups for other sections and other contexts without asking the database', async () => {
    const { controller, intents } = controllerWith(AUTHORIZED);
    expect(isNotFound(await controller.lookup(lookupBody({ section: 'directory' })))).toBe(true);
    expect(
      isNotFound(
        await controller.lookup(
          lookupBody({ 'Hunt-Context': 'public', 'Caller-Context': 'public' }),
        ),
      ),
    ).toBe(true);
    expect(intents.authorizeSwitchCall).not.toHaveBeenCalled();
  });

  it('passes the switch-side identity, number and call id, preferring Hunt-* over Caller-*', async () => {
    const { controller, intents } = controllerWith(AUTHORIZED);
    await controller.lookup(lookupBody({ 'Caller-Destination-Number': '19999999999' }));
    expect(intents.authorizeSwitchCall).toHaveBeenCalledWith({
      intentId: INTENT_ID,
      sipUsername: SIP_USER,
      destination: '12125550199',
      providerCallId: CALL_UUID,
    });
  });

  it('falls back to Caller-* when the build sends no Hunt-* fields', async () => {
    const { controller, intents } = controllerWith(AUTHORIZED);
    const body = lookupBody();
    delete (body as Record<string, unknown>)['Hunt-Context'];
    delete (body as Record<string, unknown>)['Hunt-Destination-Number'];
    await controller.lookup(body);
    expect(intents.authorizeSwitchCall).toHaveBeenCalledWith(
      expect.objectContaining({ destination: '12125550199' }),
    );
  });

  it('returns "not found" (so the static dialplan refuses) for every refusal reason', async () => {
    for (const reason of ['no-intent', 'device-mismatch', 'expired', 'already-consumed'] as const) {
      const { controller } = controllerWith({ ok: false, reason });
      expect(isNotFound(await controller.lookup(lookupBody()))).toBe(true);
    }
  });

  it('fails closed when the authorization check throws', async () => {
    const { controller } = controllerWith(new Error('database down'));
    expect(isNotFound(await controller.lookup(lookupBody()))).toBe(true);
  });

  it('returns a bridge to the carrier with the caller ID from the intent', async () => {
    const { controller } = controllerWith(AUTHORIZED);
    const xml = await controller.lookup(lookupBody());
    expect(xml).toMatch(/^<\?xml[^>]*\?>\s*<document type="freeswitch\/xml">/);
    expect(xml).toContain(`<context name="${SOFTPHONE_CONTEXT}">`);
    expect(xml).toContain(String.raw`expression="^\+?1?2125550199$"`);
    expect(xml).toContain(`effective_caller_id_number=${CALLER_ID}"`);
    expect(xml).toContain(
      '<action application="bridge" data="sofia/gateway/${carrier_gateway_name}/12125550199"/>',
    );
    expect(xml).toContain(`softphone_intent_id=${INTENT_ID}"`);
    // Nothing the device sent is trusted for the caller ID.
    expect(xml).not.toMatch(/X-Softphone-CallerId|sip_h_X-/);
    // The only variables are the FreeSWITCH globals and ${uuid}.
    const vars = [...xml.matchAll(/\$\{([^}]*)\}/g)].map((m) => m[1]).sort();
    expect([...new Set(vars)]).toEqual(
      [
        'carrier_gateway_name',
        'carrier_sip_domain',
        'max_call_minutes',
        'outbound_answer_timeout',
        'record_min_sec',
        'recordings_spool',
        'uuid',
      ].sort(),
    );
  });
});

describe('authorizedExtensionXml', () => {
  it('refuses to emit anything when a value could be expanded or break out of the XML', () => {
    expect(authorizedExtensionXml({ ...AUTHORIZED, callerIdE164: '${system(id)}' })).toBeNull();
    expect(authorizedExtensionXml({ ...AUTHORIZED, callerIdE164: '+1310555010"' })).toBeNull();
    expect(authorizedExtensionXml({ ...AUTHORIZED, deviceId: 'dev${x}' })).toBeNull();
    expect(authorizedExtensionXml({ ...AUTHORIZED, intentId: 'a"><x' })).toBeNull();
    expect(authorizedExtensionXml({ ...AUTHORIZED, destinationE164: '+442071234567' })).toBeNull();
    expect(authorizedExtensionXml({ ...AUTHORIZED, destinationE164: '+1911' })).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// SoftphoneIntentsService.authorizeSwitchCall
// ---------------------------------------------------------------------------

type Fixture = {
  credential?: Record<string, unknown> | null;
  intent?: Record<string, unknown> | null;
  number?: Record<string, unknown> | null;
};

function serviceWith(fixture: Fixture = {}) {
  const future = new Date(Date.now() + 60_000);
  const credential =
    fixture.credential === undefined
      ? {
          username: SIP_USER,
          deviceId: DEVICE_ID,
          revokedAt: null,
          expiresAt: future,
          device: { id: DEVICE_ID, userId: USER_ID, revokedAt: null },
        }
      : fixture.credential;
  let intent =
    fixture.intent === undefined
      ? {
          id: INTENT_ID,
          userId: USER_ID,
          deviceId: DEVICE_ID,
          phoneNumberId: NUMBER_ID,
          destinationE164: DESTINATION,
          callerIdE164: CALLER_ID,
          recordCall: false,
          expiresAt: future,
          consumedAt: null as Date | null,
          consumedByCallId: null as string | null,
        }
      : fixture.intent;
  const number =
    fixture.number === undefined
      ? {
          id: NUMBER_ID,
          userId: USER_ID,
          phoneNumberE164: CALLER_ID,
          active: true,
          capabilitiesVoice: true,
          outboundEnabled: true,
          // The real row always carries the owning provider; the authorization
          // result now reports it so the dialplan can pick the right gateway.
          provider: 'BULKVS' as const,
        }
      : fixture.number;

  const prisma = {
    softphoneCredential: { findUnique: vi.fn(async () => credential) },
    softphoneNumber: { findUnique: vi.fn(async () => number) },
    softphoneCallIntent: {
      findUnique: vi.fn(async () => intent),
      // Mirrors the real guarded UPDATE: only an unused, unexpired intent is claimed.
      updateMany: vi.fn(
        async ({ data }: { data: { consumedAt: Date; consumedByCallId: string } }) => {
          if (
            !intent ||
            intent['consumedAt'] ||
            (intent['expiresAt'] as Date).getTime() <= Date.now()
          ) {
            return { count: 0 };
          }
          intent = { ...intent, ...data };
          return { count: 1 };
        },
      ),
    },
  };
  const audit = { log: vi.fn(async () => undefined) };
  const service = new SoftphoneIntentsService(prisma as never, {} as never, audit as never);
  return { service, prisma, audit };
}

const request = (
  overrides: Partial<Parameters<SoftphoneIntentsService['authorizeSwitchCall']>[0]> = {},
) => ({
  intentId: INTENT_ID,
  sipUsername: SIP_USER,
  destination: '12125550199',
  providerCallId: CALL_UUID,
  ...overrides,
});

describe('SoftphoneIntentsService.authorizeSwitchCall', () => {
  it('authorizes a fresh intent for the authenticated device and consumes it once', async () => {
    const { service, prisma, audit } = serviceWith();
    const result = await service.authorizeSwitchCall(request());
    expect(result).toEqual({ ...AUTHORIZED });
    expect(prisma.softphoneCallIntent.updateMany).toHaveBeenCalledTimes(1);
    expect(audit.log).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'softphone.outbound_authorized_at_switch',
        entityId: INTENT_ID,
      }),
    );
  });

  it('accepts the three number forms the browser may dial', async () => {
    for (const destination of ['12125550199', '+12125550199', '2125550199']) {
      const { service } = serviceWith();
      expect((await service.authorizeSwitchCall(request({ destination }))).ok).toBe(true);
    }
  });

  it('rejects malformed input before touching the database', async () => {
    const cases: Array<[Partial<ReturnType<typeof request>>, string]> = [
      [{ intentId: '' }, 'no-intent'],
      [{ intentId: 'not-a-uuid' }, 'no-intent'],
      [{ sipUsername: '' }, 'no-auth-user'],
      [{ sipUsername: '1000' }, 'no-auth-user'],
      [{ providerCallId: '' }, 'no-call-id'],
      [{ destination: '911' }, 'bad-destination'],
      [{ destination: '19005550199' }, 'bad-destination'],
      [{ destination: '442071234567' }, 'bad-destination'],
    ];
    for (const [overrides, reason] of cases) {
      const { service, prisma } = serviceWith();
      expect(await service.authorizeSwitchCall(request(overrides))).toMatchObject({
        ok: false,
        reason,
      });
      expect(prisma.softphoneCredential.findUnique).not.toHaveBeenCalled();
    }
  });

  it('refuses unknown, revoked and expired credentials and revoked devices', async () => {
    const past = new Date(Date.now() - 1000);
    const base = {
      username: SIP_USER,
      deviceId: DEVICE_ID,
      revokedAt: null,
      expiresAt: new Date(Date.now() + 60_000),
      device: { id: DEVICE_ID, userId: USER_ID, revokedAt: null },
    };
    const cases: Array<[Record<string, unknown> | null, string]> = [
      [null, 'unknown-credential'],
      [{ ...base, revokedAt: past }, 'credential-revoked'],
      [{ ...base, expiresAt: past }, 'credential-revoked'],
      [{ ...base, device: { ...base.device, revokedAt: past } }, 'credential-revoked'],
    ];
    for (const [credential, reason] of cases) {
      const { service, prisma } = serviceWith({ credential });
      expect(await service.authorizeSwitchCall(request())).toMatchObject({ ok: false, reason });
      expect(prisma.softphoneCallIntent.updateMany).not.toHaveBeenCalled();
    }
  });

  it("does not let one device use (or burn) another device's intent", async () => {
    const { service, prisma } = serviceWith({
      credential: {
        username: SIP_USER,
        deviceId: 'device-OTHER',
        revokedAt: null,
        expiresAt: new Date(Date.now() + 60_000),
        device: { id: 'device-OTHER', userId: USER_ID, revokedAt: null },
      },
    });
    expect(await service.authorizeSwitchCall(request())).toMatchObject({
      ok: false,
      reason: 'device-mismatch',
    });
    expect(prisma.softphoneCallIntent.updateMany).not.toHaveBeenCalled();
  });

  it('refuses a different number than the intent was minted for, without consuming it', async () => {
    const { service, prisma } = serviceWith();
    expect(
      await service.authorizeSwitchCall(request({ destination: '13125550100' })),
    ).toMatchObject({
      ok: false,
      reason: 'destination-mismatch',
    });
    expect(prisma.softphoneCallIntent.updateMany).not.toHaveBeenCalled();
  });

  it('refuses when the caller-ID number was switched off or released after the intent', async () => {
    const live = {
      id: NUMBER_ID,
      userId: USER_ID,
      phoneNumberE164: CALLER_ID,
      active: true,
      capabilitiesVoice: true,
      outboundEnabled: true,
    };
    for (const number of [
      null,
      { ...live, active: false },
      { ...live, outboundEnabled: false },
      { ...live, userId: 'someone-else' },
      { ...live, phoneNumberE164: '+13105550111' },
    ]) {
      const { service, prisma } = serviceWith({ number });
      expect(await service.authorizeSwitchCall(request())).toMatchObject({
        ok: false,
        reason: 'number-unavailable',
      });
      expect(prisma.softphoneCallIntent.updateMany).not.toHaveBeenCalled();
    }
  });

  it('refuses a second call on the same intent but lets the same call retry the lookup', async () => {
    const { service } = serviceWith();
    expect((await service.authorizeSwitchCall(request())).ok).toBe(true);
    expect((await service.authorizeSwitchCall(request())).ok).toBe(true);
    expect(
      await service.authorizeSwitchCall(
        request({ providerCallId: '11111111-2222-4333-8444-555555555555' }),
      ),
    ).toMatchObject({ ok: false, reason: 'already-consumed' });
  });

  it('refuses a missing or expired intent', async () => {
    const missing = serviceWith({ intent: null });
    expect(await missing.service.authorizeSwitchCall(request())).toMatchObject({
      ok: false,
      reason: 'missing',
    });

    const expired = serviceWith({
      intent: {
        id: INTENT_ID,
        userId: USER_ID,
        deviceId: DEVICE_ID,
        phoneNumberId: NUMBER_ID,
        destinationE164: DESTINATION,
        callerIdE164: CALLER_ID,
        recordCall: false,
        expiresAt: new Date(Date.now() - 1000),
        consumedAt: null,
        consumedByCallId: null,
      },
    });
    expect(await expired.service.authorizeSwitchCall(request())).toMatchObject({
      ok: false,
      reason: 'expired',
    });
  });
});
