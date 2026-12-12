#!/usr/bin/env node
/**
 * The server side of the Jobs dashboard, on the FreeSWITCH box (systemd unit
 * bsp-jobs-runner.service). Every minute, for each job that can run here, it asks
 * the API for the job's lease (and reports how the job is doing and how much
 * memory is free):
 *
 * - Granted (the job's "Run on server" switch is on, and the PC let go of it): the
 *   job's container is started when it is due and the box has the memory for it.
 * - Not granted: its container, if any, is stopped and the lease given back, so the
 *   PC can take the job (and fetch its progress from here).
 *
 * It only ever touches its own containers, named bsp-job-<job>. Each one is capped
 * in memory and CPU and runs at a low CPU weight, so FreeSWITCH (and everything
 * else on the box) stays ahead of it, and the kernel kills a job before anything
 * else when memory runs out.
 *
 * Layout under BSP_JOBS_DIR (/opt/bestsoftphone-jobs):
 *   code/      the repo's workers + infra/jobs (read-only in the containers)
 *   scraper/   the Google Maps scraper the Maps refresh drives
 *   state/<job>/.cache/…   the job's progress (the PC copies it here and back)
 *   state/<job>/cache/     what the job keeps on the server only
 *   secrets/jobs.env, secrets/gcp-creds.json   (mode 600)
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const BASE = process.env.BSP_JOBS_DIR || '/opt/bestsoftphone-jobs';
const CODE = path.join(BASE, 'code');
const STATE = path.join(BASE, 'state');
const SECRETS = path.join(BASE, 'secrets');
const RUNNER_STATE = path.join(BASE, 'runner-state.json');
const QUOTA_RESET_FILE = path.join(BASE, 'quota-reset.json');
const TICK_MS = 60_000;
const RESTART_PAUSE_MS = 60_000;

// ── pure parts (tested on the PC) ─────────────────────────────────────────────

function parseEnv(text) {
  const out = {};
  for (const line of String(text).split(/\r?\n/)) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (m && !(m[1] in out)) out[m[1]] = m[2].trim().replace(/^(['"])(.*)\1$/, '$2');
  }
  return out;
}

function parseMeminfo(text) {
  const kb = (name) => Number((new RegExp(`^${name}:\\s+(\\d+)`, 'm').exec(text) || [])[1] || 0);
  return {
    availableMb: Math.round(kb('MemAvailable') / 1024),
    totalMb: Math.round(kb('MemTotal') / 1024),
  };
}

function everyMs(every) {
  if (every === 'always') return 0;
  const m = /^(\d+)(m|h)$/.exec(String(every));
  if (!m) return 3_600_000;
  return Number(m[1]) * (m[2] === 'h' ? 3_600_000 : 60_000);
}

/** Is the job due to start? `always` restarts a minute after it stops. */
function due(spec, last, now) {
  const end = last.end ? Date.parse(last.end) : 0;
  const start = last.start ? Date.parse(last.start) : 0;
  if (spec.every === 'always') return now - end >= RESTART_PAUSE_MS;
  return now - start >= everyMs(spec.every);
}

const containerName = (jobId) => `bsp-job-${jobId}`;

/** The `docker run` arguments for a job's container. */
function dockerRunArgs(jobId, spec, config, base = BASE, hasCreds = true) {
  const state = path.posix.join(base, 'state');
  const image = config.server.images[spec.image] || spec.image;
  const cwd = spec.cwd && spec.cwd !== '.' ? `/work/${spec.cwd}` : '/work';
  const mounts = [
    '-v',
    `${path.posix.join(base, 'code')}:/work:ro`,
    '-v',
    `${state}/${jobId}/.cache:/work/.cache`,
  ];
  if (hasCreds)
    mounts.push('-v', `${path.posix.join(base, 'secrets')}/gcp-creds.json:/work/gcp-creds.json:ro`);
  if (spec.cache) mounts.push('-v', `${state}/${jobId}/cache:/work/${spec.cache}`);
  if (spec.scraper) mounts.push('-v', `${path.posix.join(base, 'scraper')}:/work/scraper`);
  for (const item of spec.readState || []) {
    const [other, rel] = item.split(':');
    mounts.push('-v', `${state}/${other}/${rel}:/work/${rel}:ro`);
  }
  return [
    'run',
    '-d',
    '--init',
    '--name',
    containerName(jobId),
    '--label',
    `bestsoftphone-job=${jobId}`,
    '--memory',
    `${spec.memoryMb}m`,
    '--memory-swap',
    `${Math.round(spec.memoryMb * 1.5)}m`,
    '--cpus',
    String(spec.cpus || 1),
    '--cpu-shares',
    '256',
    '--oom-score-adj',
    '800',
    '--shm-size',
    `${spec.shmMb || 64}m`,
    '--log-opt',
    'max-size=10m',
    '--log-opt',
    'max-file=2',
    '--env-file',
    `${path.posix.join(base, 'secrets')}/jobs.env`,
    ...Object.entries(spec.env || {}).flatMap(([k, v]) => ['-e', `${k}=${v}`]),
    '-e',
    'BSP_JOB_HOST=server',
    ...mounts,
    '-w',
    cwd,
    image,
    ...spec.command,
  ];
}

/**
 * The code folder is mounted read-only, so Docker can't create the mount points
 * inside it: they have to exist in the folder on the host first.
 */
function mountPoints(spec, hasCreds) {
  const dirs = ['.cache'];
  if (spec.cache) dirs.push(spec.cache);
  if (spec.scraper) dirs.push('scraper');
  return { dirs, files: hasCreds ? ['gcp-creds.json'] : [] };
}

/** What to do this minute. */
function decide({ granted, offline, status, spec, last, now, mem, reserveMb }) {
  const running = status === 'running';
  if (offline)
    return running
      ? { act: 'keep', state: 'running', detail: 'Jobs API unreachable; kept running' }
      : { act: 'none', state: 'waiting', detail: 'Jobs API unreachable' };
  if (!granted) return status === 'missing' ? { act: 'none' } : { act: 'stop' };
  if (running) return { act: 'keep', state: 'running' };
  if (!due(spec, last, now)) {
    const next =
      spec.every === 'always'
        ? Date.parse(last.end) + RESTART_PAUSE_MS
        : Date.parse(last.start) + everyMs(spec.every);
    return {
      act: 'none',
      state: 'standing-by',
      detail: `On the server; next run ${new Date(next).toISOString().slice(0, 16).replace('T', ' ')} UTC`,
    };
  }
  const need = (spec.needMb || spec.memoryMb) + reserveMb;
  if (mem.availableMb < need) {
    return {
      act: 'none',
      state: 'waiting',
      detail: `Waiting for memory: needs ${need} MB free, the server has ${mem.availableMb} MB`,
    };
  }
  return { act: 'start', state: 'running' };
}

// ── side effects ──────────────────────────────────────────────────────────────

function log(message) {
  console.log(`[${new Date().toISOString()}] ${message}`);
}

function docker(args) {
  return spawnSync('docker', args, { encoding: 'utf8', timeout: 180_000 });
}

/**
 * Has the dashboard asked for a reset this runner has not applied yet? The
 * request is an ISO timestamp; the runner keeps the one it last applied.
 */
function needsReset(requestedAt, appliedAt) {
  if (!requestedAt) return false;
  if (!appliedAt) return true;
  return Date.parse(requestedAt) > Date.parse(appliedAt);
}

/**
 * Zero today's lookup counters in a job's SQLite caches, in a throwaway
 * container of the python image (the caches are mounted inside it).
 *
 * Only a `counters(name, day, n)` table is touched, the same one the PC's
 * reset_lookup_limits.py zeroes; saved sessions, security pauses and cached
 * results stay as they are. A cache without that table (or no state yet) is an
 * empty success: there was nothing to reset.
 */
const RESET_COUNTERS_PY = `
import datetime as dt, glob, json, sqlite3
day = dt.datetime.now(dt.timezone.utc).date().isoformat()
out = {}
for path in sorted(glob.glob('/reset/**/*.sqlite', recursive=True)):
    try:
        con = sqlite3.connect(path, timeout=60)
        try:
            with con:
                cols = {r[1] for r in con.execute('PRAGMA table_info(counters)')}
                if not {'name', 'day', 'n'} <= cols:
                    continue
                rows = con.execute('SELECT name, n FROM counters WHERE day = ?', (day,)).fetchall()
                if rows:
                    con.execute('UPDATE counters SET n = 0 WHERE day = ?', (day,))
                out[path] = {name: n for name, n in rows}
        finally:
            con.close()
    except Exception as err:
        out[path] = 'error: %s' % err
print(json.dumps(out))
`;

function resetJobCaches(jobId, config, base = BASE) {
  const state = path.join(base, 'state', jobId);
  if (!fs.existsSync(state)) return { ok: true, reset: {}, note: 'no state on the server' };
  const image = config.server.images.python || 'bestsoftphone/jobs-python:1';
  const result = docker([
    'run',
    '--rm',
    '--network',
    'none',
    '-v',
    `${state}:/reset`,
    image,
    'python',
    '-c',
    RESET_COUNTERS_PY,
  ]);
  if (result.status !== 0) {
    return {
      ok: false,
      note: (result.stderr || result.stdout || `docker exit ${result.status}`).trim().slice(0, 300),
    };
  }
  let reset = {};
  try {
    reset = JSON.parse((result.stdout || '').trim().split('\n').pop());
  } catch {
    return { ok: false, note: 'the reset container printed no counters' };
  }
  const failed = Object.entries(reset).filter(([, value]) => typeof value === 'string');
  return failed.length ? { ok: false, reset, note: failed[0][1] } : { ok: true, reset };
}

/** running | exited | created | missing, with the exit details. */
function container(jobId) {
  const r = docker([
    'inspect',
    '-f',
    '{{.State.Status}}|{{.State.ExitCode}}|{{.State.StartedAt}}|{{.State.FinishedAt}}',
    containerName(jobId),
  ]);
  if (r.status !== 0) return { status: 'missing' };
  const [status, exitCode, startedAt, finishedAt] = r.stdout.trim().split('|');
  return { status, exitCode: Number(exitCode), startedAt, finishedAt };
}

function lastLine(jobId) {
  const r = docker(['logs', '--tail', '1', containerName(jobId)]);
  const text = `${r.stdout || ''}${r.stderr || ''}`.trim().split('\n').pop() || '';
  return text.replace(/\s+/g, ' ').slice(0, 240) || null;
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

async function post(env, url, body) {
  const base = (
    env.EMAIL_FINDER_API_BASE ||
    env.PUBLIC_BASE_URL ||
    'https://api.bestsoftphone.site'
  ).replace(/\/+$/, '');
  const res = await fetch(`${base}/api/jobs/runner/${url}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-worker-token': env.EMAIL_FINDER_WORKER_TOKEN || '',
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

function stopContainer(jobId) {
  docker(['stop', '-t', '90', containerName(jobId)]);
  docker(['rm', '-f', containerName(jobId)]);
}

async function tick(config, env, memory) {
  const runnerState = readJson(RUNNER_STATE, {});
  const reports = readJson(RUNNER_STATE + '.reports', {});
  // The dashboard's one reset switch, applied once per runner and then reported.
  const resetState = readJson(QUOTA_RESET_FILE, {});
  let appliedAt = typeof resetState.appliedAt === 'string' ? resetState.appliedAt : null;
  let seen = false;
  const mem = memory();
  for (const [jobId, job] of Object.entries(config.jobs)) {
    const spec = job.server;
    if (!spec) continue;
    const last = runnerState[jobId] || {};
    const c = container(jobId);
    if (c.status === 'exited' || c.status === 'dead') {
      // It finished (or died) by itself: note when, and clear it away.
      last.end =
        c.finishedAt && !c.finishedAt.startsWith('0001') ? c.finishedAt : new Date().toISOString();
      last.exitCode = c.exitCode;
      docker(['rm', '-f', containerName(jobId)]);
      log(`${jobId}: exited with code ${c.exitCode}`);
    }
    const status = c.status === 'running' ? 'running' : c.status === 'missing' ? 'missing' : 'gone';
    const prev = reports[jobId] || { state: 'standing-by', detail: null };
    const detail = status === 'running' ? lastLine(jobId) : prev.detail;
    let answer;
    let offline = false;
    try {
      answer = await post(env, `${jobId}/lease`, {
        host: 'server',
        state: status === 'running' ? 'running' : prev.state,
        detail,
        memAvailableMb: mem.availableMb,
        memTotalMb: mem.totalMb,
        ...(appliedAt ? { quotaResetAppliedAt: appliedAt } : {}),
      });
    } catch (e) {
      offline = true;
      log(`${jobId}: jobs API unreachable (${e.message})`);
    }
    if (!offline && answer && !seen) {
      seen = true;
      const requestedAt = answer.quotaResetRequestedAt || null;
      if (needsReset(requestedAt, appliedAt)) {
        // Every server job's state, once: the counters are per job's cache.
        const outcomes = Object.entries(config.jobs)
          .filter(([, j]) => j.server)
          .map(([id]) => [id, resetJobCaches(id, config)]);
        const failed = outcomes.filter(([, r]) => !r.ok);
        if (failed.length) {
          log(`quota reset failed for ${failed[0][0]}: ${failed[0][1].note}; will retry`);
        } else {
          appliedAt = requestedAt;
          fs.mkdirSync(BASE, { recursive: true });
          fs.writeFileSync(QUOTA_RESET_FILE, JSON.stringify({ appliedAt }));
          const touched = outcomes.flatMap(([id, r]) =>
            Object.entries(r.reset || {}).map(([file, counters]) => [id, file, counters]),
          );
          const total = touched.reduce((sum, [, , counters]) => sum + Object.keys(counters).length, 0);
          log(
            `daily quotas reset: ${total} counter(s) in ${touched.length} cache(s) across ` +
              `${outcomes.length} job(s)`,
          );
        }
      }
    }
    const step = decide({
      granted: Boolean(answer && answer.run),
      offline,
      status: status === 'gone' ? 'missing' : status,
      spec,
      last,
      now: Date.now(),
      mem,
      reserveMb: config.server.reserveMb ?? 1024,
    });
    if (step.act === 'start') {
      for (const dir of [
        path.join(STATE, jobId, '.cache'),
        spec.cache && path.join(STATE, jobId, 'cache'),
      ]) {
        if (dir) fs.mkdirSync(dir, { recursive: true });
      }
      for (const item of spec.readState || []) {
        const [other, rel] = item.split(':');
        fs.mkdirSync(path.join(STATE, other, rel), { recursive: true });
        fs.mkdirSync(path.join(STATE, jobId, rel), { recursive: true });
      }
      docker(['rm', '-f', containerName(jobId)]);
      const hasCreds = fs.existsSync(path.join(SECRETS, 'gcp-creds.json'));
      const points = mountPoints(spec, hasCreds);
      for (const dir of points.dirs) fs.mkdirSync(path.join(CODE, dir), { recursive: true });
      for (const file of points.files) {
        const target = path.join(CODE, file);
        if (!fs.existsSync(target)) fs.writeFileSync(target, '');
      }
      const r = docker(dockerRunArgs(jobId, spec, config, BASE, hasCreds));
      if (r.status === 0) {
        last.start = new Date().toISOString();
        reports[jobId] = {
          state: 'running',
          detail: answer && answer.takenFrom ? 'Taken over from the PC' : 'Started',
        };
        log(`${jobId}: started (${answer && answer.reason})`);
      } else {
        reports[jobId] = {
          state: 'error',
          detail: `docker run failed: ${(r.stderr || '').trim().slice(0, 200)}`,
        };
        log(`${jobId}: docker run failed: ${(r.stderr || '').trim()}`);
      }
    } else if (step.act === 'stop') {
      log(`${jobId}: switched to the PC; stopping`);
      stopContainer(jobId);
      last.end = new Date().toISOString();
      reports[jobId] = { state: 'stopped', detail: 'Handed back to the PC' };
      try {
        await post(env, `${jobId}/release`, {
          host: 'server',
          state: 'stopped',
          detail: 'Handed back to the PC',
        });
      } catch (e) {
        log(`${jobId}: release failed (${e.message}); the lease runs out by itself`);
      }
    } else if (step.state) {
      reports[jobId] = {
        state: step.state,
        detail: step.detail ?? (step.act === 'keep' ? detail : null),
      };
    } else if (answer && !answer.run) {
      reports[jobId] = {
        state: answer.runOn === 'server' ? 'waiting' : 'standing-by',
        detail: answer.runOn === 'server' ? answer.reason : 'Runs on the PC (switch off)',
      };
    }
    runnerState[jobId] = last;
  }
  fs.writeFileSync(RUNNER_STATE, JSON.stringify(runnerState, null, 2));
  fs.writeFileSync(RUNNER_STATE + '.reports', JSON.stringify(reports, null, 2));
}

async function shutdown(config, env) {
  // Leave nothing running unattended: a job without its runner could outlive its lease.
  for (const jobId of Object.keys(config.jobs)) {
    if (container(jobId).status !== 'missing') {
      log(`${jobId}: runner stopping; stopping its container`);
      stopContainer(jobId);
      try {
        await post(env, `${jobId}/release`, {
          host: 'server',
          state: 'stopped',
          detail: 'Server runner stopped',
        });
      } catch {
        // The lease runs out by itself.
      }
    }
  }
}

async function main() {
  const config = JSON.parse(
    fs.readFileSync(path.join(CODE, 'workers', 'jobs', 'jobs.json'), 'utf8'),
  );
  const env = parseEnv(fs.readFileSync(path.join(SECRETS, 'jobs.env'), 'utf8'));
  if (!env.EMAIL_FINDER_WORKER_TOKEN)
    throw new Error('secrets/jobs.env has no EMAIL_FINDER_WORKER_TOKEN');
  const memory = () => parseMeminfo(fs.readFileSync('/proc/meminfo', 'utf8'));
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    await shutdown(config, env);
    process.exit(0);
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  log(
    `runner started for ${Object.keys(config.jobs)
      .filter((j) => config.jobs[j].server)
      .join(', ')}`,
  );
  for (;;) {
    try {
      await tick(config, env, memory);
    } catch (e) {
      log(`tick failed: ${e.stack || e.message}`);
    }
    await new Promise((r) => setTimeout(r, TICK_MS));
  }
}

if (require.main === module) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}

module.exports = {
  parseEnv,
  parseMeminfo,
  everyMs,
  due,
  dockerRunArgs,
  decide,
  containerName,
  mountPoints,
  needsReset,
};
