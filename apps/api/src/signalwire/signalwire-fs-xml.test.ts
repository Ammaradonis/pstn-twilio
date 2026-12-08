import { describe, expect, it } from 'vitest';

import {
  SIGNALWIRE_CONTEXT,
  signalwireDirectoryXml,
  signalwireEchoExtensionXml,
  signalwireNotFoundXml,
  signalwirePstnExtensionXml,
} from './signalwire-fs-xml';

const IDS = {
  callId: '11111111-1111-4111-8111-111111111111',
  intentId: '22222222-2222-4222-8222-222222222222',
  deviceId: '33333333-3333-4333-8333-333333333333',
  userId: '44444444-4444-4444-8444-444444444444',
};

const pstn = {
  callId: IDS.callId,
  intentId: IDS.intentId,
  deviceId: IDS.deviceId,
  destinationE164: '+13125550123',
  callerIdE164: '+12025550147',
  gatewayName: 'sw_verified_main',
  maxCallSeconds: 3600,
};

describe('mod_xml_curl documents', () => {
  it('answers "not found" in the shape FreeSWITCH expects', () => {
    const xml = signalwireNotFoundXml();
    expect(xml).toContain('<document type="freeswitch/xml">');
    expect(xml).toContain('<section name="result">');
    expect(xml).toContain('<result status="not found"/>');
  });

  it('wraps the directory user in <users> and pins the SignalWire context', () => {
    const xml = signalwireDirectoryXml({
      username: 'sw_ABCDEFGHIJKLMNOPQRST',
      a1Hash: '939e7578ed9e3c518a452acee763bce9',
      domain: 'sip-signalwire.example.test',
      deviceId: IDS.deviceId,
      userId: IDS.userId,
    });
    expect(xml).not.toBeNull();
    expect(xml).toMatch(
      /<group name="signalwire">\s*<users>\s*<user id="sw_ABCDEFGHIJKLMNOPQRST">/,
    );
    expect(xml).toContain('<param name="a1-hash" value="939e7578ed9e3c518a452acee763bce9"/>');
    expect(xml).toContain(`<variable name="user_context" value="${SIGNALWIRE_CONTEXT}"/>`);
    // No plaintext password, no toll_allow, no caller-ID variables a device could lean on.
    expect(xml).not.toMatch(/name="password"|toll_allow|effective_caller_id/);
  });

  it('refuses to render a directory entry built from unsafe values', () => {
    const base = {
      username: 'sw_ABCDEFGHIJKLMNOPQRST',
      a1Hash: '939e7578ed9e3c518a452acee763bce9',
      domain: 'sip-signalwire.example.test',
      deviceId: IDS.deviceId,
      userId: IDS.userId,
    };
    expect(signalwireDirectoryXml({ ...base, username: 'sw_"/><x' })).toBeNull();
    expect(signalwireDirectoryXml({ ...base, a1Hash: '${system(id)}' })).toBeNull();
    expect(signalwireDirectoryXml({ ...base, domain: 'evil"domain' })).toBeNull();
    expect(signalwireDirectoryXml({ ...base, deviceId: 'not-a-uuid' })).toBeNull();
  });

  it('bridges an authorized call to exactly one SignalWire gateway, with no fallback', () => {
    const xml = signalwirePstnExtensionXml(pstn)!;
    expect(xml).not.toBeNull();
    const bridges = xml.match(/application="bridge"/g) ?? [];
    expect(bridges).toHaveLength(1);
    expect(xml).toContain('sofia/gateway/sw_verified_main/+13125550123');
    expect(xml).not.toMatch(/[|,]sofia\/gateway/); // no failover list
    expect(xml).toContain('data="continue_on_fail=false"');
    expect(xml).toContain('data="hangup_after_bridge=true"');
    expect(xml).toContain('data="sip_copy_custom_headers=false"');
    expect(xml).toContain('data="ignore_early_media=false"');
    expect(xml).toContain('data="execute_on_answer=sched_hangup +3600 ALLOTTED_TIMEOUT"');
    expect(xml).toContain('data="media_timeout=30000"');
    expect(xml).toContain("absolute_codec_string='PCMU,PCMA'");
    expect(xml).toContain('rtp_secure_media_outbound=mandatory:AES_CM_128_HMAC_SHA1_80');
  });

  it('never fabricates an identity header and never names another carrier', () => {
    const xml = signalwirePstnExtensionXml(pstn)!;
    expect(xml).not.toMatch(/P-Asserted-Identity|sip_h_Identity|sip_h_P-|Remote-Party-ID/i);
    expect(xml.toLowerCase()).not.toContain('bulkvs');
    expect(xml.toLowerCase()).not.toContain('twilio');
    expect(xml).not.toContain('X-SW-Intent');
  });

  it('refuses anything that is not a dialable NANPA number or a safe gateway', () => {
    expect(signalwirePstnExtensionXml({ ...pstn, destinationE164: '+911' })).toBeNull();
    expect(signalwirePstnExtensionXml({ ...pstn, destinationE164: '+442071838750' })).toBeNull();
    expect(
      signalwirePstnExtensionXml({ ...pstn, destinationE164: '+13125550123${system(reboot)}' }),
    ).toBeNull();
    expect(signalwirePstnExtensionXml({ ...pstn, gatewayName: 'bulkvs' })).toBeNull();
    expect(
      signalwirePstnExtensionXml({ ...pstn, gatewayName: 'sw_a|sofia/gateway/bulkvs' }),
    ).toBeNull();
    expect(signalwirePstnExtensionXml({ ...pstn, callerIdE164: '${caller}' })).toBeNull();
    expect(signalwirePstnExtensionXml({ ...pstn, maxCallSeconds: 10 })).toBeNull();
    expect(signalwirePstnExtensionXml({ ...pstn, callId: 'x' })).toBeNull();
  });

  it('answers the echo test locally and never bridges it', () => {
    const xml = signalwireEchoExtensionXml({ ...IDS, extension: '9196' })!;
    expect(xml).toContain('application="echo"');
    expect(xml).toContain('application="answer"');
    expect(xml).toContain('data="+120 ALLOTTED_TIMEOUT"');
    expect(xml).not.toContain('bridge');
    expect(xml).not.toContain('sofia/gateway');
    expect(signalwireEchoExtensionXml({ ...IDS, extension: '9196;x' })).toBeNull();
  });
});
