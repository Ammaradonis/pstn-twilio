'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  parseMeminfo,
  everyMs,
  due,
  dockerRunArgs,
  decide,
  mountPoints,
  needsReset,
} = require('./runner.cjs');

const config = JSON.parse(
  fs.readFileSync(path.join(__dirname, '..', '..', 'workers', 'jobs', 'jobs.json'), 'utf8'),
);
const NOW = Date.parse('2026-12-09T22:00:00Z');
const iso = (msAgo) => new Date(NOW - msAgo).toISOString();
const MEM = { availableMb: 4300, totalMb: 7740 };

test('reads free memory from /proc/meminfo', () => {
  assert.deepEqual(
    parseMeminfo('MemTotal:  7925760 kB\nMemFree: 1 kB\nMemAvailable:   4403200 kB\n'),
    {
      availableMb: 4300,
      totalMb: 7740,
    },
  );
});

test('runs each job as often as it ran on the PC', () => {
  assert.equal(everyMs('1h'), 3_600_000);
  assert.equal(everyMs('6h'), 21_600_000);
  assert.equal(everyMs('always'), 0);
  const hourly = { every: '1h' };
  assert.equal(due(hourly, {}, NOW), true);
  assert.equal(due(hourly, { start: iso(30 * 60_000) }, NOW), false);
  assert.equal(due(hourly, { start: iso(61 * 60_000) }, NOW), true);
  const always = { every: 'always' };
  assert.equal(due(always, { end: iso(10_000) }, NOW), false);
  assert.equal(due(always, { end: iso(70_000) }, NOW), true);
});

test('caps each container and keeps it behind everything else on the box', () => {
  const args = dockerRunArgs(
    'maps-refresh',
    config.jobs['maps-refresh'].server,
    config,
    '/opt/bsp',
  );
  const flag = (name) => args[args.indexOf(name) + 1];
  assert.equal(flag('--name'), 'bsp-job-maps-refresh');
  assert.equal(flag('--memory'), '2560m');
  assert.equal(flag('--cpu-shares'), '256');
  assert.equal(flag('--oom-score-adj'), '800');
  assert.ok(args.includes('/opt/bsp/code:/work:ro'));
  assert.ok(args.includes('/opt/bsp/state/maps-refresh/.cache:/work/.cache'));
  assert.ok(args.includes('/opt/bsp/scraper:/work/scraper'));
  assert.ok(args.includes('MAPS_SCRAPER_DIR=/work/scraper'));
  assert.deepEqual(args.slice(-4), [
    'mcr.microsoft.com/playwright:v1.58.2-noble',
    'node',
    'workers/maps-refresh/refresh.cjs',
    'run',
  ]);
});

test('runs the email finder signed out and without the phone', () => {
  const args = dockerRunArgs(
    'email-finder',
    config.jobs['email-finder'].server,
    config,
    '/opt/bsp',
  );
  for (const env of [
    'EMAIL_FINDER_ROLE=research',
    'EMAIL_FINDER_GALAXY=off',
    'EMAIL_FINDER_GOOGLE_COOKIES=off',
  ]) {
    assert.ok(args.includes(env), env);
  }
  assert.ok(args.includes('/opt/bsp/state/email-finder/cache:/work/workers/email-finder/.cache'));
  assert.equal(args[args.indexOf('-w') + 1], '/work/workers/email-finder');
});

test('gives opening hours the Maps progress read-only', () => {
  const args = dockerRunArgs(
    'opening-hours',
    config.jobs['opening-hours'].server,
    config,
    '/opt/bsp',
  );
  assert.ok(
    args.includes('/opt/bsp/state/maps-refresh/.cache/maps-refresh:/work/.cache/maps-refresh:ro'),
  );
});

test('starts a due job only with the lease and the memory for it', () => {
  const spec = { every: '1h', memoryMb: 2560, needMb: 1600 };
  const base = { offline: false, spec, last: {}, now: NOW, mem: MEM, reserveMb: 1024 };
  assert.equal(decide({ ...base, granted: true, status: 'missing' }).act, 'start');
  assert.equal(decide({ ...base, granted: false, status: 'missing' }).act, 'none');
  assert.equal(decide({ ...base, granted: false, status: 'running' }).act, 'stop');
  assert.equal(decide({ ...base, granted: true, status: 'running' }).act, 'keep');
  const tight = decide({
    ...base,
    granted: true,
    status: 'missing',
    mem: { availableMb: 2000, totalMb: 7740 },
  });
  assert.equal(tight.act, 'none');
  assert.equal(tight.state, 'waiting');
  assert.match(tight.detail, /needs 2624 MB free, the server has 2000 MB/);
  const notDue = decide({
    ...base,
    granted: true,
    status: 'missing',
    last: { start: iso(10 * 60_000) },
  });
  assert.equal(notDue.state, 'standing-by');
  assert.match(notDue.detail, /next run 2026-12-09 22:50 UTC/);
});

test('keeps a running job, and starts nothing, while the API is unreachable', () => {
  const base = {
    spec: { every: '1h', memoryMb: 1 },
    last: {},
    now: NOW,
    mem: MEM,
    reserveMb: 0,
    granted: false,
    offline: true,
  };
  assert.equal(decide({ ...base, status: 'running' }).act, 'keep');
  assert.equal(decide({ ...base, status: 'missing' }).act, 'none');
});

test('creates the mount points the read-only code folder cannot', () => {
  assert.deepEqual(mountPoints(config.jobs['maps-refresh'].server, true), {
    dirs: ['.cache', 'scraper'],
    files: ['gcp-creds.json'],
  });
  // Meta ads imports part of the email finder, which writes its own cache folder.
  assert.deepEqual(mountPoints(config.jobs['meta-ads'].server, false).dirs, [
    '.cache',
    'workers/email-finder/.cache',
  ]);
});

// ── the dashboard's one quota reset ──────────────────────────────────────────

test('applies a reset request once, and only when it is newer than the last', () => {
  assert.equal(needsReset(null, null), false);
  assert.equal(needsReset('2026-12-12T18:00:00.000Z', null), true);
  assert.equal(needsReset('2026-12-12T18:00:00.000Z', '2026-12-12T17:00:00.000Z'), true);
  assert.equal(needsReset('2026-12-12T18:00:00.000Z', '2026-12-12T18:00:00.000Z'), false);
  assert.equal(needsReset('2026-12-12T17:00:00.000Z', '2026-12-12T18:00:00.000Z'), false);
});