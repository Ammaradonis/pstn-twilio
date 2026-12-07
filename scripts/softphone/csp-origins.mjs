#!/usr/bin/env node
/**
 * Adds (or removes) the FreeSWITCH WSS/HTTPS origins in both CSP files.
 *
 * Why a script rather than a hand edit: `twilio-infra.txt` §20.18 records that the CSP
 * lives in two files that must stay byte-identical (`apps/web/public/_headers`, which
 * Pages serves, and `deploy/cloudflare-pages/_headers`, the documented copy), and that a
 * mismatch produces a *production-only* failure that looks like a provider fault. A
 * script that rewrites both, verifies every pre-existing origin is preserved, and can
 * be re-run idempotently is the only way that stays true across deployments.
 *
 * Usage:
 *   node scripts/softphone/csp-origins.mjs --host sip.example.com
 *   node scripts/softphone/csp-origins.mjs --host sip.example.com --check
 *   node scripts/softphone/csp-origins.mjs --host sip.example.com --remove
 *
 * Exits non-zero on --check when the files do not already contain the origins, so it
 * can gate a deployment.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');

const FILES = [
  join(ROOT, 'apps', 'web', 'public', '_headers'),
  join(ROOT, 'deploy', 'cloudflare-pages', '_headers'),
];

function parseArgs(argv) {
  const args = { check: false, remove: false, host: null };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--check') args.check = true;
    else if (arg === '--remove') args.remove = true;
    else if (arg === '--host') args.host = argv[(index += 1)] ?? null;
    else if (arg.startsWith('--host=')) args.host = arg.slice('--host='.length);
  }
  return args;
}

/** The exact origins a browser needs in order to talk to the media server. */
export function originsFor(host) {
  return [`https://${host}`, `wss://${host}`];
}

/** Every origin currently in `connect-src`, so a rewrite can be proven lossless. */
export function existingOrigins(cspLine) {
  const match = /connect-src ([^;]+)/.exec(cspLine);
  if (!match) return [];
  return match[1].trim().split(/\s+/).filter(Boolean);
}

function rewrite(cspLine, host, remove) {
  const found = /connect-src ([^;]+);/.exec(cspLine);
  if (!found) throw new Error('Content-Security-Policy has no connect-src directive');
  const current = found[1].trim().split(/\s+/).filter(Boolean);
  const wanted = originsFor(host);

  const next = remove
    ? current.filter((origin) => !wanted.includes(origin))
    : [...new Set([...current, ...wanted])];

  const replaced = `connect-src ${next.join(' ')};`;
  return { line: cspLine.replace(found[0], replaced), before: current, after: next };
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.host) {
    console.error('--host is required, e.g. --host sip.softphone.example.com');
    process.exit(2);
  }
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i.test(args.host)) {
    console.error(`--host is not a valid DNS name: ${args.host}`);
    process.exit(2);
  }

  let failing = false;
  const updated = [];

  for (const file of FILES) {
    const original = readFileSync(file, 'utf8');
    const lines = original.split('\n');
    const index = lines.findIndex((line) => line.includes('Content-Security-Policy:'));
    if (index === -1) {
      console.error(`${file}: no Content-Security-Policy line found`);
      process.exitCode = 1;
      failing = true;
      continue;
    }

    const { line, before, after } = rewrite(lines[index], args.host, args.remove);
    const missing = originsFor(args.host).filter((origin) => !before.includes(origin));

    if (args.check) {
      if (missing.length > 0) {
        console.error(`${file}: missing ${missing.join(', ')}`);
        failing = true;
      } else {
        console.log(`${file}: ok`);
      }
    } else {
      lines[index] = line;
      updated.push({ file, content: lines.join('\n'), before, after });
    }

    // A rewrite must never drop an origin that was already there.
    for (const origin of before) {
      if (!after.includes(origin)) {
        console.error(`${file}: refusing to remove pre-existing origin ${origin}`);
        failing = true;
      }
    }
  }

  if (args.check) {
    process.exit(failing ? 1 : 0);
  }

  for (const entry of updated) {
    writeFileSync(entry.file, entry.content, 'utf8');
    const added = entry.after.filter((origin) => !entry.before.includes(origin));
    const removed = entry.before.filter((origin) => !entry.after.includes(origin));
    console.log(
      `${entry.file}: ${entry.after.length} connect-src origin(s)` +
        (added.length ? `, added ${added.join(', ')}` : '') +
        (removed.length ? `, removed ${removed.join(', ')}` : ''),
    );
  }

  // Both copies must be identical, or Pages serves something different from the doc.
  const [first, second] = FILES.map((file) => readFileSync(file, 'utf8'));
  if (first !== second) {
    console.error('The two _headers files differ after rewriting. Fix them before deploying.');
    process.exit(1);
  }

  if (failing) process.exit(1);
}

if (process.argv[1] && process.argv[1].endsWith('csp-origins.mjs')) {
  main();
}
