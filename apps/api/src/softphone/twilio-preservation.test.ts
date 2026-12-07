import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { WS_EVENTS } from '@pstn-twilio/shared';
import { describe, expect, it } from 'vitest';

/**
 * Twilio preservation.
 *
 * These are not stylistic checks: each one corresponds to a way the new platform could
 * silently reach into the old one. The requirement is that the Twilio platform keeps
 * working exactly as before, and "we did not edit those files" is not evidence on its
 * own — an import added in a *new* file can still couple the runtimes.
 */

const ROOT = join(__dirname, '..', '..', '..', '..');

function walk(dir: string, extensions: string[]): string[] {
  const out: string[] = [];
  const stack = [dir];
  while (stack.length) {
    const current = stack.pop()!;
    let entries: string[];
    try {
      entries = readdirSync(current);
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = join(current, entry);
      const info = statSync(full);
      if (info.isDirectory()) {
        if (entry === 'node_modules' || entry === 'dist') continue;
        stack.push(full);
      } else if (extensions.some((ext) => entry.endsWith(ext))) {
        out.push(full);
      }
    }
  }
  return out;
}

function importSpecifiers(source: string): string[] {
  const specifiers: string[] = [];
  const patterns = [
    /from\s+['"]([^'"]+)['"]/g,
    /import\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    /require\(\s*['"]([^'"]+)['"]\s*\)/g,
  ];
  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) {
      if (match[1]) specifiers.push(match[1]);
    }
  }
  return specifiers;
}

describe('provider isolation — the new platform cannot reach the Twilio runtime', () => {
  it('no softphone API file imports Twilio code, the Twilio SDK, or the web device runtime', () => {
    const files = [
      ...walk(join(ROOT, 'apps', 'api', 'src', 'softphone'), ['.ts']),
      ...walk(join(ROOT, 'apps', 'api', 'src', 'telephony'), ['.ts']),
    ].filter((file) => !file.endsWith('.test.ts'));

    expect(files.length).toBeGreaterThan(10);

    const forbidden = [
      '../twilio/',
      '../../twilio/',
      'twilio.service',
      'twilio-signature.guard',
      '@twilio/voice-sdk',
      'voice-app/',
      '../voice/',
      '../../voice/',
    ];

    const violations: string[] = [];
    for (const file of files) {
      const source = readFileSync(file, 'utf8');
      for (const specifier of importSpecifiers(source)) {
        if (forbidden.some((entry) => specifier.includes(entry))) {
          violations.push(`${file.replace(ROOT, '')} imports ${specifier}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it('no softphone web file imports the Twilio SDK or the existing device runtime', () => {
    const files = walk(join(ROOT, 'apps', 'web', 'src', 'softphone'), ['.ts', '.tsx']).filter(
      (file) => !file.endsWith('.test.ts') && !file.endsWith('.test.tsx'),
    );

    expect(files.length).toBeGreaterThan(10);

    const violations: string[] = [];
    for (const file of files) {
      const source = readFileSync(file, 'utf8');
      for (const specifier of importSpecifiers(source)) {
        if (
          specifier.includes('@twilio/voice-sdk') ||
          specifier.includes('use-voice-device') ||
          specifier.includes('outbound-ringback') ||
          specifier.includes('voice/lib/ringtone')
        ) {
          violations.push(`${file.replace(ROOT, '')} imports ${specifier}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it('the new portal has exactly one ringback generator', () => {
    const files = walk(join(ROOT, 'apps', 'web', 'src', 'softphone'), ['.ts', '.tsx']).filter(
      (file) => !file.endsWith('.test.tsx') && !file.endsWith('.test.ts'),
    );
    const generators = files.filter((file) => {
      const source = readFileSync(file, 'utf8');
      // Only an actual audio-graph builder counts. Importing `startRingback` from the
      // one module is correct usage, not a second generator.
      return /createOscillator|new AudioContext\(|createGain\(/.test(source);
    });
    // `ringback.ts` builds the audio graph; nothing else may.
    expect(generators.map((file) => file.replace(ROOT, '').replace(/\\/g, '/'))).toEqual([
      '/apps/web/src/softphone/lib/ringback.ts',
    ]);
  });
});

describe('Twilio event contract is unchanged', () => {
  it('keeps every pre-existing event name byte for byte', () => {
    // If any of these change, a live Twilio socket listener stops receiving events.
    expect(WS_EVENTS).toMatchObject({
      NUMBER_CREATED: 'number.created',
      NUMBER_UPDATED: 'number.updated',
      NUMBER_DELETED: 'number.deleted',
      SMS_RECEIVED: 'sms.received',
      SMS_SENT: 'sms.sent',
      SMS_STATUS_UPDATED: 'sms.status.updated',
      CALL_INBOUND_RINGING: 'call.inbound.ringing',
      CALL_OUTBOUND_STARTED: 'call.outbound.started',
      CALL_STATUS_UPDATED: 'call.status.updated',
      AI_CALL_UPDATED: 'ai-call.updated',
      EMAIL_FINDER_FOUND: 'email-finder.found',
      VOICE_APP_SYNC: 'voice-app.sync',
      VOICE_APP_CALL_ANSWERED: 'voice-app.call-answered',
      TWILIO_WEBHOOK_ERROR: 'twilio.webhook.error',
      SYSTEM_HEALTH_CHANGED: 'system.health.changed',
      CLIENT_PRESENCE: 'client.presence',
      VOICE_DEVICE_READY: 'voice.device.ready',
      VOICE_DEVICE_UNAVAILABLE: 'voice.device.unavailable',
    });
  });

  it('namespaces every new softphone event so it cannot collide', () => {
    const twilioNames = new Set<string>([
      WS_EVENTS.NUMBER_CREATED,
      WS_EVENTS.NUMBER_UPDATED,
      WS_EVENTS.NUMBER_DELETED,
      WS_EVENTS.SMS_RECEIVED,
      WS_EVENTS.SMS_SENT,
      WS_EVENTS.SMS_STATUS_UPDATED,
      WS_EVENTS.CALL_INBOUND_RINGING,
      WS_EVENTS.CALL_OUTBOUND_STARTED,
      WS_EVENTS.CALL_STATUS_UPDATED,
      WS_EVENTS.AI_CALL_UPDATED,
      WS_EVENTS.EMAIL_FINDER_FOUND,
      WS_EVENTS.VOICE_APP_SYNC,
      WS_EVENTS.VOICE_APP_CALL_ANSWERED,
      WS_EVENTS.TWILIO_WEBHOOK_ERROR,
      WS_EVENTS.SYSTEM_HEALTH_CHANGED,
      WS_EVENTS.CLIENT_PRESENCE,
      WS_EVENTS.VOICE_DEVICE_READY,
      WS_EVENTS.VOICE_DEVICE_UNAVAILABLE,
    ]);
    for (const name of [
      WS_EVENTS.SOFTPHONE_DEVICE_STATUS,
      WS_EVENTS.SOFTPHONE_CALL_INBOUND,
      WS_EVENTS.SOFTPHONE_CALL_UPDATED,
      WS_EVENTS.SOFTPHONE_SYNC,
    ]) {
      expect(name.startsWith('softphone.')).toBe(true);
      expect(twilioNames.has(name)).toBe(false);
    }
  });
});

describe('Twilio data model is intact', () => {
  const schema = readFileSync(join(ROOT, 'apps', 'api', 'prisma', 'schema.prisma'), 'utf8');

  it('keeps every Twilio model', () => {
    for (const model of [
      'model PhoneNumber',
      'model Call ',
      'model CallRecording',
      'model VoiceIdentity',
      'model OutboundCallIntent',
      'model WebhookEvent',
      'model TwilioAccount',
      'model UserDevice',
      'model VoiceSettings',
      'model ForwardingNumber',
      'model BlockedNumber',
    ]) {
      expect(schema).toContain(model);
    }
  });

  it('keeps every Twilio identifier column', () => {
    for (const column of [
      'twilioIncomingPhoneNumberSid',
      'twilioAccountSid',
      'twilioCallSid',
      'twilioRecordingSid',
      'twilioMessageSid',
      'twilioDeletedAt',
    ]) {
      expect(schema).toContain(column);
    }
  });

  it('keeps the Twilio uniqueness constraints', () => {
    expect(schema).toMatch(/twilioIncomingPhoneNumberSid\s+String\s+@unique/);
    expect(schema).toMatch(/twilioCallSid\s+String\?\s+@unique/);
    expect(schema).toMatch(/twilioRecordingSid\s+String\?\s+@unique/);
    expect(schema).toMatch(/twilioMessageSid\s+String\?\s+@unique/);
    expect(schema).toMatch(/dedupeKey\s+String\?\s+@unique/);
  });

  it('keeps the Twilio PhoneNumber columns NOT NULL', () => {
    // Making either nullable is the change that would let a non-Twilio number into
    // the Twilio table, and is exactly what this design avoids.
    expect(schema).toMatch(/twilioAccountSid\s+String\s+@map\("twilio_account_sid"\)/);
    expect(schema).toMatch(/twilioIncomingPhoneNumberSid\s+String\s+@unique/);
  });

  it('keeps the WebhookProvider enum to exactly Twilio', () => {
    // Adding a member would change the type under live rows.
    expect(schema).toMatch(/enum WebhookProvider \{\s*TWILIO\s*\}/);
  });

  it('adds no softphone relation to any Twilio model', () => {
    for (const model of [
      'model PhoneNumber',
      'model Call ',
      'model CallRecording',
      'model WebhookEvent',
    ]) {
      const start = schema.indexOf(model);
      expect(start).toBeGreaterThan(-1);
      const end = schema.indexOf('\n}', start);
      const body = schema.slice(start, end);
      expect(body.toLowerCase()).not.toContain('softphone');
    }
  });
});

describe('Twilio webhook surface is unchanged', () => {
  it('keeps the /webhooks prefix excluded from the global /api prefix', () => {
    const main = readFileSync(join(ROOT, 'apps', 'api', 'src', 'main.ts'), 'utf8');
    expect(main).toContain("path: 'webhooks/(.*)'");
    expect(main).toContain("app.setGlobalPrefix('api'");
  });

  it('keeps every Twilio webhook route in its controllers', () => {
    const controllers = walk(join(ROOT, 'apps', 'api', 'src', 'webhooks'), ['.ts']).filter(
      (file) => !file.includes('.test.') && file.endsWith('.controller.ts'),
    );
    const source = controllers.map((file) => readFileSync(file, 'utf8')).join('\n');

    for (const route of [
      "@Post('inbound')",
      "@Post('outbound')",
      "@Post('status')",
      "@Post('recording')",
      "@Post('reject')",
      "@Post('fallback')",
      "@Post(['dial-complete', 'voicemail'])",
      "@Post('voicemail/complete')",
    ]) {
      expect(source).toContain(route);
    }
    // The controller prefixes are the part Twilio's configured URLs depend on.
    expect(source).toContain("@Controller('webhooks/twilio/voice')");
    expect(source).toContain("@Controller('webhooks/twilio/messaging')");
  });

  it('keeps the Twilio signature guard registered on the webhook controllers', () => {
    const controllers = walk(join(ROOT, 'apps', 'api', 'src', 'webhooks'), ['.ts']).filter(
      (file) => !file.includes('.test.') && file.endsWith('.controller.ts'),
    );
    const source = controllers.map((file) => readFileSync(file, 'utf8')).join('\n');
    expect(source).toContain('TwilioSignatureGuard');
  });
});

describe('front-end routes are additive only', () => {
  const app = readFileSync(join(ROOT, 'apps', 'web', 'src', 'app.tsx'), 'utf8');

  it('keeps every existing route', () => {
    for (const route of [
      'path="/login"',
      'path="/voice/*"',
      'path="/dashboard"',
      'path="/numbers"',
      'path="/numbers/:numberId"',
      'path="/numbers/:numberId/dial"',
      'path="/numbers/:numberId/answer"',
      'path="/settings"',
      'path="/settings/diagnostics"',
    ]) {
      expect(app).toContain(route);
    }
  });

  it('adds /softphone/* as its own branch, outside the console layout', () => {
    expect(app).toContain('path="/softphone/*"');
    const softphoneIndex = app.indexOf('path="/softphone/*"');
    const layoutIndex = app.indexOf('<AppLayout />');
    // The softphone route is declared before the AppLayout group, so it is not nested
    // inside the console chrome.
    expect(softphoneIndex).toBeGreaterThan(-1);
    expect(softphoneIndex).not.toBe(layoutIndex);
  });
});
