import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';

import { SIGNALWIRE_EVENTS, WS_EVENTS } from '@pstn-twilio/shared';
import { describe, expect, it } from 'vitest';

/**
 * SignalWire isolation and Twilio / BulkVS preservation.
 *
 * Each check is a concrete way the third platform could reach into the first two. "We
 * did not edit those files" is not evidence by itself: a single import added in a NEW
 * file can couple two runtimes, and one migration statement can lock a live table.
 */

const ROOT = join(__dirname, '..', '..', '..', '..');
const API_SRC = join(ROOT, 'apps', 'api', 'src');
const SW_API = join(API_SRC, 'signalwire');

function walk(dir: string, extensions: string[]): string[] {
  const out: string[] = [];
  const stack = [dir];
  while (stack.length) {
    const current = stack.pop()!;
    if (!existsSync(current)) continue;
    for (const entry of readdirSync(current)) {
      const full = join(current, entry);
      if (statSync(full).isDirectory()) {
        if (entry !== 'node_modules' && entry !== 'dist') stack.push(full);
      } else if (extensions.some((ext) => entry.endsWith(ext))) {
        out.push(full);
      }
    }
  }
  return out;
}

function imports(source: string): string[] {
  const found: string[] = [];
  for (const pattern of [
    /from\s+['"]([^'"]+)['"]/g,
    /import\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    /require\(\s*['"]([^'"]+)['"]\s*\)/g,
  ]) {
    for (const match of source.matchAll(pattern)) if (match[1]) found.push(match[1]);
  }
  return found;
}

const rel = (file: string) => file.replace(ROOT, '').replace(/\\/g, '/');
const isTest = (file: string) =>
  /\.(test|e2e\.test)\.tsx?$/.test(file) || file.includes(`${'testing'}`);
const swProductionFiles = [
  ...walk(SW_API, ['.ts']).filter((file) => !isTest(file)),
  join(API_SRC, 'signalwire-app.module.ts'),
  join(API_SRC, 'signalwire-main.ts'),
];

describe('the Twilio API process never loads SignalWire code', () => {
  it('AppModule and main.ts do not import anything SignalWire', () => {
    for (const file of ['app.module.ts', 'main.ts']) {
      const source = readFileSync(join(API_SRC, file), 'utf8');
      expect(imports(source).filter((s) => /signalwire/i.test(s))).toEqual([]);
      expect(source).not.toMatch(/Signalwire/);
    }
  });

  it('only the SignalWire entry point and app module import the SignalWire module', () => {
    // Resolve each relative import, so the pre-existing inert stub at
    // telephony/providers/signalwire/ (part of the BulkVS registry, untouched) is not
    // confused with the new module at src/signalwire/.
    const appModule = join(API_SRC, 'signalwire-app.module');
    const violations: string[] = [];
    for (const file of walk(API_SRC, ['.ts'])) {
      if (file.startsWith(SW_API + sep) || /signalwire-(main|app\.module)\.ts$/.test(file))
        continue;
      for (const specifier of imports(readFileSync(file, 'utf8'))) {
        if (!specifier.startsWith('.')) continue;
        const target = resolve(dirname(file), specifier);
        if (target.startsWith(SW_API + sep) || target === SW_API || target === appModule) {
          violations.push(`${rel(file)} imports ${specifier}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it('the Twilio build entry is unchanged: nest-cli has no entryFile and no SignalWire reference', () => {
    const nestCli = readFileSync(join(ROOT, 'apps', 'api', 'nest-cli.json'), 'utf8');
    expect(nestCli).not.toMatch(/entryFile|signalwire/i);
    const fly = readFileSync(join(ROOT, 'deploy', 'fly.toml'), 'utf8');
    expect(fly).not.toMatch(/signalwire/i);
    expect(fly).toMatch(/app\s*=\s*['"]pstn-twilio-api['"]/);
  });
});

describe('SignalWire code cannot reach the Twilio or BulkVS runtimes', () => {
  it('imports no Twilio, BulkVS-softphone, voice, webhook, auth-issuing or realtime module', () => {
    expect(swProductionFiles.length).toBeGreaterThan(15);
    const forbidden = [
      /(^|\/)twilio(\/|$)/,
      /^twilio$/,
      /@twilio\//,
      /\/softphone\//,
      /\/telephony\//,
      /\/voice\//,
      /\/voice-app\//,
      /\/webhooks\//,
      /\/auth\//,
      /\/realtime\//,
      /\/recordings\//,
      /\/audit\//,
      /\/calls\//,
      /\/numbers\//,
      /\/sms-campaign\//,
      /\/ai-calls\//,
    ];
    const violations: string[] = [];
    for (const file of swProductionFiles) {
      for (const specifier of imports(readFileSync(file, 'utf8'))) {
        if (forbidden.some((pattern) => pattern.test(specifier)))
          violations.push(`${rel(file)} imports ${specifier}`);
      }
    }
    expect(violations).toEqual([]);
  });

  it('reads no TWILIO_, BULKVS_, SOFTPHONE_, FREESWITCH_ or COTURN_ variable', () => {
    const violations: string[] = [];
    for (const file of swProductionFiles) {
      const source = readFileSync(file, 'utf8');
      const hits = source.match(
        /['"`](TWILIO|BULKVS|SOFTPHONE|FREESWITCH|COTURN)_[A-Z0-9_]+['"`]/g,
      );
      if (hits) violations.push(`${rel(file)}: ${hits.join(', ')}`);
    }
    expect(violations).toEqual([]);
  });

  it('never imports the test kit from production code', () => {
    const violations = swProductionFiles.filter((file) =>
      imports(readFileSync(file, 'utf8')).some((s) => s.includes('testing/')),
    );
    expect(violations.map(rel)).toEqual([]);
  });

  it('talks to SignalWire with GET only (no resource is ever created, bought or changed)', () => {
    const client = readFileSync(join(SW_API, 'signalwire-rest.client.ts'), 'utf8');
    const methods = [...client.matchAll(/method:\s*['"](\w+)['"]/g)].map((m) => m[1]);
    expect(methods).toEqual(['GET']);
    expect(client).not.toMatch(/\b(POST|PUT|PATCH|DELETE)\b/);
    // And nothing else in the platform calls fetch() at all.
    const fetchers = swProductionFiles.filter((file) =>
      /\bfetch\(/.test(readFileSync(file, 'utf8')),
    );
    expect(fetchers.map(rel)).toEqual(['/apps/api/src/signalwire/signalwire-rest.client.ts']);
  });

  it('only ever bridges to sw_* gateways defined on the SignalWire host', () => {
    const xml = readFileSync(join(SW_API, 'signalwire-fs-xml.ts'), 'utf8');
    expect(xml).toContain('const SAFE_GATEWAY = /^sw_[a-z0-9_]{1,40}$/;');
    expect(xml).not.toMatch(/sofia\/gateway\/(bulkvs|twilio)/i);
  });
});

describe('SignalWire data is additive and cannot touch existing tables', () => {
  const migration = readFileSync(
    join(
      ROOT,
      'apps',
      'api',
      'prisma',
      'migrations',
      '20261208120000_signalwire_platform',
      'migration.sql',
    ),
    'utf8',
  );
  const sql = migration
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n');
  const statements = sql
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean);

  it('every statement creates or constrains a signalwire object', () => {
    expect(statements.length).toBeGreaterThan(30);
    for (const statement of statements) {
      expect(statement).toMatch(
        /^(CREATE TYPE "Signalwire|CREATE TABLE "signalwire_|CREATE (UNIQUE )?INDEX "signalwire_|ALTER TABLE "signalwire_)/,
      );
      // `ON DELETE` / `ON UPDATE` are foreign-key actions between new tables, not data changes.
      const body = statement.replace(/\bON (DELETE|UPDATE)\b/g, '');
      expect(body).not.toMatch(/\bDROP\b|\bRENAME\b|\bTRUNCATE\b|\bDELETE\b|\bUPDATE\b/i);
    }
  });

  it('references no existing table (no foreign key to users or any Twilio/BulkVS table)', () => {
    for (const statement of statements.filter((s) => /REFERENCES/.test(s))) {
      expect(statement).toMatch(/REFERENCES "signalwire_/);
    }
    expect(sql).not.toMatch(
      /"users"|"calls"|"phone_numbers"|"softphone_|"call_recordings"|"do_not_call_numbers"/,
    );
  });

  it('adds SignalWire models with no relation to an existing model, and edits none', () => {
    const schema = readFileSync(join(ROOT, 'apps', 'api', 'prisma', 'schema.prisma'), 'utf8');
    const marker = schema.indexOf('// SIGNALWIRE PLATFORM');
    expect(marker).toBeGreaterThan(0);
    const before = schema.slice(0, marker);
    const after = schema.slice(marker);
    expect(before).not.toMatch(/Signalwire/);
    const models = [...after.matchAll(/^model (\w+) \{([\s\S]*?)^\}/gm)];
    expect(models.length).toBeGreaterThanOrEqual(15);
    for (const [, name] of models) expect(name.startsWith('Signalwire')).toBe(true);
    const fieldTypes = models.flatMap(([, , body]) =>
      [...body.matchAll(/^[ \t]+\w+[ \t]+(\w+)(\[\])?\??[ \t]/gm)].map((m) => m[1]),
    );
    const scalars = new Set([
      'String',
      'Int',
      'Boolean',
      'DateTime',
      'Json',
      'Decimal',
      'BigInt',
      'Float',
      'Bytes',
    ]);
    expect(fieldTypes.length).toBeGreaterThan(100);
    const foreign = fieldTypes.filter((t) => !scalars.has(t) && !t.startsWith('Signalwire'));
    expect(foreign).toEqual([]);
  });
});

describe('SignalWire realtime events are namespaced', () => {
  it('prefixes every event with signalwire. and collides with no Twilio or softphone event', () => {
    const existing = new Set<string>(Object.values(WS_EVENTS));
    for (const name of Object.values(SIGNALWIRE_EVENTS)) {
      expect(name.startsWith('signalwire.')).toBe(true);
      expect(existing.has(name)).toBe(false);
    }
  });

  it('uses its own Socket.IO namespace', () => {
    const gateway = readFileSync(join(SW_API, 'signalwire-realtime.gateway.ts'), 'utf8');
    expect(gateway).toContain("namespace: '/signalwire'");
  });
});

describe('SignalWire web code is isolated from the Twilio and BulkVS clients', () => {
  const webDir = join(ROOT, 'apps', 'web', 'src', 'signalwire');
  const files = walk(webDir, ['.ts', '.tsx']).filter((file) => !isTest(file));

  it('imports neither the Twilio SDK, the Twilio device runtime, the BulkVS softphone, nor the shared fetch client', () => {
    const violations: string[] = [];
    for (const file of files) {
      for (const specifier of imports(readFileSync(file, 'utf8'))) {
        if (
          specifier.includes('@twilio/') ||
          specifier.includes('use-voice-device') ||
          /(^|\/)softphone\//.test(specifier) ||
          /(^|\/)lib\/api-client$/.test(specifier) ||
          /(^|\/)lib\/socket/.test(specifier)
        ) {
          violations.push(`${rel(file)} imports ${specifier}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it('never names a SignalWire REST credential in browser code', () => {
    const violations = files.filter((file) =>
      /SIGNALWIRE_(API_TOKEN|PROJECT_ID|SPACE)|VITE_SIGNALWIRE_(API_TOKEN|PROJECT|SPACE)/.test(
        readFileSync(file, 'utf8'),
      ),
    );
    expect(violations.map(rel)).toEqual([]);
  });

  it('never persists a SIP password to browser storage', () => {
    const violations = files.filter((file) => {
      const source = readFileSync(file, 'utf8');
      return /(localStorage|sessionStorage|indexedDB)[\s\S]{0,200}password/i.test(source);
    });
    expect(violations.map(rel)).toEqual([]);
  });
});
