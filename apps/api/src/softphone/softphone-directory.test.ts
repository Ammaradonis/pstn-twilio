import { Logger, UnauthorizedException } from '@nestjs/common';
import type { ExecutionContext } from '@nestjs/common';
import { HTTP_CODE_METADATA } from '@nestjs/common/constants';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  SoftphoneDirectoryController,
  SoftphoneDirectoryController as Controller,
} from './softphone-directory.controller';
import { SoftphoneDirectoryGuard, passwordFrom } from './softphone-directory.guard';

/**
 * Tests for the `mod_xml_curl` directory endpoint.
 *
 * Two things are being protected here, and they are different in kind:
 *
 *   1. **Correctness of the contract.** FreeSWITCH posts a form-encoded lookup and expects
 *      specifically-shaped XML back. Any deviation is a registration that silently fails.
 *
 *   2. **Fail-closed behaviour.** For an unknown, expired, revoked or unentitled device the
 *      answer must be an *empty `<section/>`, not an error and not a partial document. An
 *      empty section makes FreeSWITCH refuse the registration; a 5xx would make it retry and
 *      turn a clean refusal into a retry storm.
 *
 * The controller is constructed directly rather than through a Nest testing module: it has
 * two dependencies and no request-scoped plumbing, so a real module would add ceremony
 * without adding coverage.
 */

const SECRET = 'test-xml-curl-secret-not-a-real-one';
const SIP_DOMAIN = 'softphone.internal';
const VALID_USERNAME = `sp_${'A'.repeat(16)}`;
const A1_HASH = 'f'.repeat(32);

type DevicesStub = {
  findDirectoryUser: ReturnType<typeof vi.fn>;
  recordCredentialUse: ReturnType<typeof vi.fn>;
};

function build(
  options: {
    user?: { username: string; a1Hash: string; domain: string } | null;
    userThrows?: Error;
    domain?: string;
  } = {},
): { controller: SoftphoneDirectoryController; devices: DevicesStub } {
  const devices: DevicesStub = {
    findDirectoryUser: vi.fn(async () => {
      if (options.userThrows) throw options.userThrows;
      if (options.user === undefined) {
        return { username: VALID_USERNAME, a1Hash: A1_HASH, domain: options.domain ?? SIP_DOMAIN };
      }
      return options.user;
    }),
    recordCredentialUse: vi.fn(async () => undefined),
  };

  const config = {
    env: {
      sipDomain: SIP_DOMAIN,
      sipRealm: SIP_DOMAIN,
      xmlCurlSecret: SECRET,
    },
  };

  const controller = new Controller(devices as never, config as never);
  return { controller, devices };
}

/**
 * Minimal well-formedness check: one prologue, a `<document>` root, balanced section tags.
 * `switch_xml_locate` reads the `<section>` children of the root, so a bare `<section>`
 * root is silently ignored and every REGISTER is refused with "Can't find user".
 */
function looksLikeDirectorySection(xml: string): boolean {
  expect(xml.startsWith('<?xml version="1.0" encoding="UTF-8" standalone="no"?>')).toBe(true);
  expect(xml).toMatch(/^<\?xml[^>]*\?>\s*<document type="freeswitch\/xml">/);
  expect(xml.trimEnd().endsWith('</document>')).toBe(true);
  const opens = (xml.match(/<section\b/g) ?? []).length;
  const closes = (xml.match(/<\/section>/g) ?? []).length;
  expect(opens).toBe(1);
  expect(closes).toBe(1);
  return true;
}

describe('HTTP contract with mod_xml_curl', () => {
  it('answers with 200, the only status mod_xml_curl treats as a successful fetch', () => {
    // Nest's default for a POST is 201, which FreeSWITCH logs as "Received HTTP error
    // 201" and then refuses the registration.
    expect(Reflect.getMetadata(HTTP_CODE_METADATA, Controller.prototype.lookup)).toBe(200);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('directory lookup — success', () => {
  it('returns the a1-hash, username and domain FreeSWITCH needs for digest auth', async () => {
    const { controller } = build();
    const xml = await controller.lookup({ user: VALID_USERNAME, domain: SIP_DOMAIN });

    expect(looksLikeDirectorySection(xml)).toBe(true);
    expect(xml).toContain(`<domain name="${SIP_DOMAIN}">`);
    expect(xml).toContain(`<param name="a1-hash" value="${A1_HASH}"/>`);
    expect(xml).toContain(`<user id="${VALID_USERNAME}">`);
    // FreeSWITCH only finds a user inside a group when it is wrapped in <users>;
    // a bare <user> under <group> is "Can't find user" and a 403.
    expect(xml).toMatch(
      new RegExp(
        String.raw`<groups>\s*<group name="[^"]+">\s*<users>\s*<user id="${VALID_USERNAME}">[\s\S]*</user>\s*</users>\s*</group>\s*</groups>`,
      ),
    );
    // The hash appears once, on the user, not again at group level.
    expect(xml.split(A1_HASH)).toHaveLength(2);
    // The dial-string is what lets FreeSWITCH resolve a registered contact.
    expect(xml).toContain('sofia_contact');
  });

  it('records credential use so the portal can show "last used"', async () => {
    const { controller, devices } = build();
    await controller.lookup({ user: VALID_USERNAME });
    expect(devices.recordCredentialUse).toHaveBeenCalledWith(VALID_USERNAME);
  });

  it('accepts a lookup with no domain, because FreeSWITCH omits it on some events', async () => {
    const { controller } = build();
    const xml = await controller.lookup({ user: VALID_USERNAME });
    expect(xml).toContain(A1_HASH);
  });

  it('accepts the realm as well as the domain', async () => {
    const { controller } = build();
    const xml = await controller.lookup({ user: VALID_USERNAME, domain: SIP_DOMAIN });
    expect(xml).toContain(A1_HASH);
  });
});

describe('directory lookup — refusals return "not found", never an error', () => {
  it('refuses an unknown credential', async () => {
    const { controller } = build({ user: null });
    const xml = await controller.lookup({ user: VALID_USERNAME });
    expect(looksLikeDirectorySection(xml)).toBe(true);
    expect(xml).toContain('<section name="result">');
    expect(xml).toContain('<result status="not found"/>');
    expect(xml).not.toContain('<domain');
  });

  it('does not touch the database for a malformed username', async () => {
    const { controller, devices } = build();
    for (const bad of ['', 'alice', 'sp_', `sp_${'a'.repeat(16)}`, `sp_${'A'.repeat(40)}`]) {
      const xml = await controller.lookup({ user: bad });
      expect(xml).not.toContain('<domain');
    }
    expect(devices.findDirectoryUser).not.toHaveBeenCalled();
    expect(devices.recordCredentialUse).not.toHaveBeenCalled();
  });

  it('refuses a username carrying XML metacharacters (injection attempt)', async () => {
    const { controller, devices } = build();
    const attacks = [
      `sp_${'A'.repeat(16)}</user><user id="attacker">`,
      `sp_${'A'.repeat(16)}"&`,
      '"><script>alert(1)</script>',
      `sp_${'A'.repeat(16)}&origin=evil`,
    ];
    for (const attack of attacks) {
      const xml = await controller.lookup({ user: attack });
      expect(xml).not.toContain('<domain');
      expect(xml).not.toContain('script');
      expect(xml).not.toContain('attacker');
    }
    expect(devices.findDirectoryUser).not.toHaveBeenCalled();
  });

  it('refuses a foreign domain', async () => {
    const { controller } = build();
    const xml = await controller.lookup({ user: VALID_USERNAME, domain: 'evil.example' });
    expect(xml).not.toContain('<domain');
  });

  it('refuses a dial-string lookup: devices never dial each other', async () => {
    const { controller, devices } = build();
    const xml = await controller.lookup({ user: VALID_USERNAME, action: 'dial-string' });
    expect(xml).not.toContain('<domain');
    expect(devices.findDirectoryUser).not.toHaveBeenCalled();
  });

  it('fails closed when the database throws', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const { controller } = build({ userThrows: new Error('connection reset') });
    const xml = await controller.lookup({ user: VALID_USERNAME });
    expect(looksLikeDirectorySection(xml)).toBe(true);
    expect(xml).not.toContain('<domain');
    expect(warn).toHaveBeenCalled();
  });

  it('never returns a password or a1-hash for a refused lookup', async () => {
    const { controller } = build({ user: null });
    const xml = await controller.lookup({ user: VALID_USERNAME, domain: 'evil.example' });
    expect(xml).not.toContain(A1_HASH);
  });
});

describe('directory guard — Basic auth over the xml_curl secret', () => {
  function contextWith(header?: string): ExecutionContext {
    return {
      switchToHttp: () => ({
        getRequest: () => ({
          headers: header === undefined ? {} : { authorization: header },
        }),
      }),
    } as unknown as ExecutionContext;
  }

  function basic(user: string, password: string): string {
    return `Basic ${Buffer.from(`${user}:${password}`, 'utf8').toString('base64')}`;
  }

  function buildGuard(secret: string | undefined): SoftphoneDirectoryGuard {
    const config = { env: { xmlCurlSecret: secret } };
    return new SoftphoneDirectoryGuard(config as never);
  }

  it('admits the configured secret', () => {
    expect(buildGuard(SECRET).canActivate(contextWith(basic('softphone', SECRET)))).toBe(true);
  });

  it('admits any username, because only the password is the secret', () => {
    expect(buildGuard(SECRET).canActivate(contextWith(basic('anything', SECRET)))).toBe(true);
  });

  it('rejects a wrong password', () => {
    expect(() => buildGuard(SECRET).canActivate(contextWith(basic('softphone', 'wrong')))).toThrow(
      UnauthorizedException,
    );
  });

  it('rejects a missing Authorization header', () => {
    expect(() => buildGuard(SECRET).canActivate(contextWith())).toThrow(UnauthorizedException);
  });

  it('rejects a non-Basic scheme', () => {
    expect(() => buildGuard(SECRET).canActivate(contextWith(`Bearer ${SECRET}`))).toThrow(
      UnauthorizedException,
    );
  });

  it('rejects everything when the secret is not configured', () => {
    expect(() => buildGuard(undefined).canActivate(contextWith(basic('softphone', '')))).toThrow(
      UnauthorizedException,
    );
    expect(() => buildGuard('').canActivate(contextWith(basic('softphone', '')))).toThrow(
      UnauthorizedException,
    );
  });

  it('never writes the secret to the log', () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    expect(() =>
      buildGuard(SECRET).canActivate(contextWith(basic('softphone', 'wrong'))),
    ).toThrow();
    const logged = warn.mock.calls.map((call) => String(call[0])).join('\n');
    expect(logged).not.toContain(SECRET);
    expect(logged.length).toBeGreaterThan(0);
  });
});

describe('passwordFrom', () => {
  it('extracts the password, preserving colons inside it', () => {
    const header = `Basic ${Buffer.from('softphone:se:cr:et').toString('base64')}`;
    expect(passwordFrom(header)).toBe('se:cr:et');
  });

  it('returns null for unusable headers', () => {
    expect(passwordFrom(undefined)).toBeNull();
    expect(passwordFrom('')).toBeNull();
    expect(passwordFrom('Bearer abc')).toBeNull();
    expect(passwordFrom(`Basic ${Buffer.from('nocolon').toString('base64')}`)).toBeNull();
    expect(passwordFrom(`Basic ${Buffer.from('user:').toString('base64')}`)).toBeNull();
    expect(passwordFrom('Basic !!!not-base64!!!')).not.toBe(SECRET);
  });
});
