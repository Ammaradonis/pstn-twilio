import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

// The CSP is loaded as a module-level import so the functions can be exercised
// without spawning a process. The script's `main()` only runs when it is the entry
// point, which is why importing it here is side-effect free.
import { existingOrigins, originsFor } from '../../../../../scripts/softphone/csp-origins.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..', '..', '..', '..');
const HEADERS = [
  join(ROOT, 'apps', 'web', 'public', '_headers'),
  join(ROOT, 'deploy', 'cloudflare-pages', '_headers'),
];

function cspLine(path: string): string {
  const line = readFileSync(path, 'utf8')
    .split('\n')
    .find((entry) => entry.includes('Content-Security-Policy:'));
  if (!line) throw new Error(`no CSP line in ${path}`);
  return line;
}

describe('CSP — the two copies must agree', () => {
  it('keeps apps/web/public/_headers and deploy/cloudflare-pages/_headers identical', () => {
    const [first, second] = HEADERS.map((path) => readFileSync(path, 'utf8'));
    expect(first).toBe(second);
  });
});

describe('CSP — Twilio origins are preserved verbatim', () => {
  // Requirement §19: "Add the new API/WSS/media-related origins appropriately while
  // retaining all existing Twilio origins." This is the regression proof.
  const REQUIRED = [
    'https://api.bestsoftphone.site',
    'wss://api.bestsoftphone.site',
    'https://pstn-twilio-api.fly.dev',
    'wss://pstn-twilio-api.fly.dev',
    'https://*.twilio.com',
    'wss://*.twilio.com',
    'https://media.twiliocdn.com',
    "'self'",
  ];

  it.each(HEADERS)('%s keeps every existing connect-src origin', (path) => {
    const origins = existingOrigins(cspLine(path));
    for (const origin of REQUIRED) {
      expect(origins).toContain(origin);
    }
  });

  it.each(HEADERS)('%s keeps the media-src Twilio entries', (path) => {
    const line = cspLine(path);
    const media = /media-src ([^;]+)/.exec(line)?.[1] ?? '';
    expect(media).toContain('https://*.twilio.com');
    expect(media).toContain('https://media.twiliocdn.com');
    expect(media).toContain('blob:');
    expect(media).toContain('mediastream:');
  });

  it.each(HEADERS)('%s keeps the permissions and framing directives', (path) => {
    const line = cspLine(path);
    expect(line).toContain("frame-ancestors 'none'");
    expect(line).toContain("default-src 'self'");
  });
});

describe('CSP origin helper', () => {
  it('derives both the https and wss origin for a host', () => {
    expect(originsFor('sip.example.test')).toEqual([
      'https://sip.example.test',
      'wss://sip.example.test',
    ]);
  });

  it('parses the origins out of a connect-src directive', () => {
    const line =
      "Content-Security-Policy: default-src 'self'; connect-src 'self' https://a.test wss://a.test; frame-ancestors 'none'";
    expect(existingOrigins(line)).toEqual(["'self'", 'https://a.test', 'wss://a.test']);
  });
});
