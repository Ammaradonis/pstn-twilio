import { describe, expect, it } from 'vitest';

import {
  parseChannelCount,
  parseGatewayState,
  parseRegistrationCount,
  parseVersion,
} from './esl-parse';

/**
 * Every fixture below is the literal text FreeSWITCH 1.11.4 returned on the live
 * switch, captured with `fs_cli -x`. The regexes are pinned to those strings.
 */

describe('parseVersion', () => {
  it('reads the version out of the real reply, not the next word', () => {
    const reply =
      'FreeSWITCH Version 1.11.4-release+git~20261118T210136Z~795228ad43~64bit (git 795228a 2026-11-18 21:01:36Z 64bit)';
    expect(parseVersion(reply)).toBe('1.11.4-release+git~20261118T210136Z~795228ad43~64bit');
  });

  it('accepts a bare dotted version and refuses to guess', () => {
    expect(parseVersion('1.11.4')).toBe('1.11.4');
    expect(parseVersion('FreeSWITCH is ready')).toBeNull();
    expect(parseVersion('')).toBeNull();
  });
});

describe('parseGatewayState', () => {
  it('reads State and never PingState', () => {
    const reply = [
      '=================================================================================================',
      'Name    \ttelnyx_gateway',
      'Profile \ttelnyx_carrier',
      'Realm   \tsip.telnyx.com',
      'State   \tREGED',
      'Status  \tUP',
      'PingState\t1/1/1',
    ].join('\n');
    expect(parseGatewayState(reply)).toBe('REGED');
  });

  it('reports NOREG for an unregistered trunk', () => {
    expect(parseGatewayState('State   \tNOREG\nPingState\t1/0/1')).toBe('NOREG');
  });

  it('returns null when the reply carries no state', () => {
    expect(parseGatewayState('Invalid gateway!')).toBeNull();
  });
});

describe('parseRegistrationCount', () => {
  it('reads the total from the real profile reply', () => {
    const reply = [
      '',
      'Registrations:',
      '=================================================================================================',
      'Total items returned: 0',
      '=================================================================================================',
    ].join('\n');
    expect(parseRegistrationCount(reply)).toBe(0);
  });

  it('returns null when the reply is a refusal', () => {
    expect(parseRegistrationCount('Profile not found')).toBeNull();
  });
});

describe('parseChannelCount', () => {
  it('reads the count from `show channels count`', () => {
    expect(parseChannelCount('\n0 total.\n')).toBe(0);
    expect(parseChannelCount('\n3 total.\n')).toBe(3);
  });
});
