#!/usr/bin/env node
/**
 * The PC side of the Jobs dashboard: runs one PC job only while the API says the
 * PC may, and hands it to the FreeSWITCH server when its "Run on server" switch is
 * turned on.
 *
 *   node workers/jobs/run-job.cjs <job>          (what the scheduled task runs)
 *   node workers/jobs/run-job.cjs <job> --once   (ask once, print the answer, exit)
 *
 * The scheduled task starts this as before (at log-in and on its timer). It asks the
 * API for the job's lease:
 *
 * - Granted: it fetches the job's progress from the server first if the server ran
 *   it last, then starts the job and renews the lease every minute.
 * - The switch moved the job to the server: it stops the job, copies the job's
 *   progress files to the server, and lets go of the lease, so the server can start.
 * - Not granted: it exits (or, for the email finder, keeps a small phone-only part
 *   running on the PC: the Galaxy A20e is plugged in here).
 *
 * If the API can't be reached, the job keeps the side it last ran on: a PC job
 * keeps running on the PC, and a job last placed on the server doesn't start here.
 *
 * Needs only Node, and Windows' own tar.exe and ssh.exe for the hand-over.
 */
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const REPO = path.resolve(__dirname, '..', '..');
const CONFIG_FILE = path.join(__dirname, 'jobs.json');
const RUN_DIR = path.join(REPO, '.cache', 'jobs');
const RENEW_MS = 60_000;

// ── small pure helpers (tested) ───────────────────────────────────────────────

/** KEY=VALUE lines; comments, blanks and anything else are ignored. */
function parseEnv(text) {
  const out = {};
  for (const line of String(text).split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let value = m[2].trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (!(m[1] in out)) out[m[1]] = value;
  }
  return out;
}

/** Process env first, then .env, then env.txt (the same order as the workers). */
function loadEnv(repo = REPO, env = process.env) {
  const merged = {};
  for (const file of ['env.txt', '.env']) {
    try {
      Object.assign(merged, parseEnv(fs.readFileSync(path.join(repo, file), 'utf8')));
    } catch {
      // Missing file: fine.
    }
  }
  for (const [k, v] of Object.entries(env)) if (v) merged[k] = v;
  return merged;
}

function apiBase(env) {
  return (
    env.EMAIL_FINDER_API_BASE ||
    env.PUBLIC_BASE_URL ||
    'https://api.bestsoftphone.site'
  ).replace(/\/+$/, '');
}

/** Normalize a job's state entries to { path, newestDirs?, exclude[] }. */
function stateEntries(job) {
  return (job.state || []).map((entry) =>
    typeof entry === 'string' ? { path: entry, exclude: [] } : { exclude: [], ...entry },
  );
}

/**
 * The repo-relative paths to copy for a folder entry with `newestDirs`: its
 * top-level files, and only its N newest sub-folders (by name, which for the Maps
 * refresh is the ISO week, so "newest" sorts last).
 */
function folderMembers(
  entry,
  list = (dir) => fs.readdirSync(dir, { withFileTypes: true }),
  repo = REPO,
) {
  const abs = path.join(repo, entry.path);
  let items;
  try {
    items = list(abs);
  } catch {
    return [];
  }
  const files = items.filter((d) => d.isFile()).map((d) => d.name);
  const dirs = items
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();
  const keep = entry.newestDirs ? dirs.slice(-entry.newestDirs) : dirs;
  return [...files, ...keep]
    .filter((name) => !(entry.exclude || []).includes(name))
    .map((name) => `${entry.path}/${name}`);
}

/** The repo-relative paths that move with the job, present on this PC. */
function statePaths(
  job,
  exists = (p) => fs.existsSync(path.join(REPO, p)),
  members = folderMembers,
) {
  const out = [];
  for (const entry of stateEntries(job)) {
    if (entry.newestDirs) out.push(...members(entry));
    else if (exists(entry.path)) out.push(entry.path);
  }
  return out;
}

/** tar --exclude patterns: each name at the top and at any depth. */
function excludes(job) {
  const names = [...new Set(stateEntries(job).flatMap((e) => e.exclude || []))];
  return names.flatMap((name) => [name, `*/${name}`]);
}

/** What the runner does with the API's answer. */
function plan(answer, { holding, fallback }) {
  if (answer.run) return holding ? 'keep' : 'start';
  if (answer.runOn === 'server') return holding ? 'hand-over' : fallback ? 'fallback' : 'stand-by';
  return holding ? 'stop' : 'wait';
}

// ── side effects ──────────────────────────────────────────────────────────────

function log(job, message) {
  const line = `[${new Date().toISOString()}] ${job}: ${message}`;
  console.log(line);
  try {
    fs.mkdirSync(RUN_DIR, { recursive: true });
    fs.appendFileSync(path.join(RUN_DIR, 'run-job.log'), line + '\n');
  } catch {
    // Logging is best effort.
  }
}

function lastPlacement(jobId) {
  try {
    return JSON.parse(fs.readFileSync(path.join(RUN_DIR, `${jobId}.json`), 'utf8')).runOn || 'pc';
  } catch {
    return 'pc';
  }
}

function rememberPlacement(jobId, runOn) {
  try {
    fs.mkdirSync(RUN_DIR, { recursive: true });
    fs.writeFileSync(
      path.join(RUN_DIR, `${jobId}.json`),
      JSON.stringify({ runOn, at: new Date().toISOString() }),
    );
  } catch {
    // Best effort.
  }
}

async function post(env, url, body) {
  const res = await fetch(`${apiBase(env)}/api/jobs/runner/${url}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-worker-token': env.EMAIL_FINDER_WORKER_TOKEN || '',
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} from the jobs API`);
  return res.json();
}

function sshArgs(server) {
  const key = server.key.replace(/^~/, os.homedir());
  return [
    '-i',
    key,
    '-o',
    'BatchMode=yes',
    '-o',
    'ConnectTimeout=20',
    '-o',
    'StrictHostKeyChecking=accept-new',
    `${server.user}@${server.host}`,
  ];
}

/** Pipe `tar` into `ssh` (push) or the other way round (pull). Resolves to an error text or null. */
function pipe(first, second) {
  return new Promise((resolve) => {
    const a = spawn(first[0], first.slice(1), {
      cwd: first.cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const b = spawn(second[0], second.slice(1), {
      cwd: second.cwd,
      stdio: ['pipe', 'ignore', 'pipe'],
      windowsHide: true,
    });
    let err = '';
    a.stderr.on('data', (d) => (err += d));
    b.stderr.on('data', (d) => (err += d));
    a.stdout.pipe(b.stdin);
    let done = 0;
    let codes = [];
    const finish = (code) => {
      codes.push(code);
      if (++done === 2)
        resolve(codes.every((c) => c === 0) ? null : err.trim().slice(-400) || `exit ${codes}`);
    };
    a.on('close', finish);
    b.on('close', finish);
    a.on('error', (e) => (err += e.message));
    b.on('error', (e) => (err += e.message));
  });
}

const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

async function pushState(config, jobId) {
  const job = config.jobs[jobId];
  const paths = statePaths(job);
  if (paths.length === 0) return null;
  const dest = `${config.server.dir}/state/${jobId}`;
  const tar = ['tar', '-czf', '-', ...excludes(job).flatMap((p) => ['--exclude', p]), ...paths];
  tar.cwd = REPO;
  const ssh = [
    'ssh',
    ...sshArgs(config.server),
    `mkdir -p ${shq(dest)} && tar -xzf - -C ${shq(dest)}`,
  ];
  return pipe(tar, ssh);
}

async function pullState(config, jobId) {
  const job = config.jobs[jobId];
  const roots = stateEntries(job).map((e) => e.path);
  if (roots.length === 0) return null;
  const src = `${config.server.dir}/state/${jobId}`;
  // Only what exists on the server (a file the server never wrote is kept here).
  const list = roots.map(shq).join(' ');
  const remote = `cd ${shq(src)} 2>/dev/null && tar -czf - $(for p in ${list}; do [ -e "$p" ] && echo "$p"; done)`;
  const ssh = ['ssh', ...sshArgs(config.server), remote];
  const tar = ['tar', '-xzf', '-'];
  tar.cwd = REPO;
  return pipe(ssh, tar);
}

function alive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function killTree(pid) {
  if (!pid) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true });
  } else {
    try {
      process.kill(-pid, 'SIGTERM');
    } catch {
      try {
        process.kill(pid, 'SIGTERM');
      } catch {
        // Already gone.
      }
    }
  }
}

/** A running job: a child we own, or (Meta ads) the PID its launcher wrote down. */
class JobProcess {
  constructor(jobId, job, extraEnv, env) {
    this.jobId = jobId;
    this.job = job;
    this.extraEnv = extraEnv;
    this.env = env;
    this.child = null;
    this.exit = null;
    this.restarts = 0;
    this.startedAt = 0;
    this.verifiedPid = null;
  }

  start() {
    const pc = this.job.pc;
    const exe = path.isAbsolute(pc.command[0]) ? pc.command[0] : path.join(REPO, pc.command[0]);
    const cmd = fs.existsSync(exe) ? exe : pc.command[0];
    this.exit = null;
    this.startedAt = Date.now();
    this.verifiedPid = null;
    this.child = spawn(cmd, pc.command.slice(1), {
      cwd: path.join(REPO, pc.cwd || '.'),
      env: { ...process.env, ...(pc.env || {}), ...this.extraEnv },
      stdio: 'ignore',
      windowsHide: true,
    });
    this.child.on('exit', (code) => {
      this.exit = code ?? 1;
    });
    this.child.on('error', (e) => {
      log(this.jobId, `could not start: ${e.message}`);
      this.exit = 1;
    });
  }

  /** The PID that is the job itself (the launcher's for a detached job). */
  jobPid() {
    const pc = this.job.pc;
    if (!pc.pidFile) return this.child && this.exit === null ? this.child.pid : null;
    try {
      const pid = Number(fs.readFileSync(path.join(REPO, pc.pidFile), 'utf8').trim());
      if (!alive(pid)) return null;
      if (pid === this.verifiedPid) return pid;
      // Check the command line once per PID: a recycled PID is someone else.
      if (pc.pidMatch && process.platform === 'win32') {
        const q = spawnSync(
          'powershell.exe',
          [
            '-NoProfile',
            '-Command',
            `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`,
          ],
          { encoding: 'utf8', windowsHide: true },
        );
        if (!String(q.stdout).includes(pc.pidMatch)) return null;
      }
      this.verifiedPid = pid;
      return pid;
    } catch {
      return null;
    }
  }

  /** Still running? Restarts the child after a code-change exit. */
  running() {
    const pc = this.job.pc;
    if (pc.pidFile) {
      if (this.child && this.exit === null) return true; // the launcher is still going
      if (this.jobPid()) return true;
      // The pass writes its PID a moment after the launcher returns.
      return Date.now() - this.startedAt < 90_000 && this.verifiedPid === null;
    }
    if (this.exit === null) return true;
    if (pc.restartCode !== undefined && this.exit === pc.restartCode && this.restarts < 20) {
      this.restarts += 1;
      log(this.jobId, 'restarting on new code');
      this.start();
      return true;
    }
    return false;
  }

  stop() {
    killTree(this.child && this.exit === null ? this.child.pid : null);
    if (this.job.pc.pidFile) killTree(this.jobPid());
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main(argv = process.argv.slice(2)) {
  const jobId = argv[0];
  const once = argv.includes('--once');
  const config = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
  const job = config.jobs[jobId];
  if (!job) {
    console.error(`Unknown job "${jobId}". Jobs: ${Object.keys(config.jobs).join(', ')}`);
    return 2;
  }
  const env = loadEnv();
  if (!env.EMAIL_FINDER_WORKER_TOKEN) {
    log(jobId, 'EMAIL_FINDER_WORKER_TOKEN is not set; running on the PC without the dashboard.');
  }

  let proc = null; // the job (or its phone-only fallback) when running here
  let mode = null; // 'job' | 'fallback'
  let state = 'standing-by';
  let detail = null;
  let waits = 0;

  // The dashboard's one reset switch reaches a host through the lease: the API
  // says which request is pending, the host applies it locally and says when.
  const RESET_FILE = path.join(RUN_DIR, 'quota-reset.json');
  const lastApplied = () => {
    try {
      return JSON.parse(fs.readFileSync(RESET_FILE, 'utf8')).appliedAt || null;
    } catch {
      return null;
    }
  };
  const rememberApplied = (appliedAt) => {
    fs.mkdirSync(RUN_DIR, { recursive: true });
    fs.writeFileSync(RESET_FILE, JSON.stringify({ appliedAt }));
  };
  /**
   * Reset this PC's daily lookup counters, which is where the A20e's, the free
   * Google's and the social counters live. The other jobs have nothing to reset,
   * but they still report that they saw the request.
   */
  const applyReset = async (requestedAt) => {
    if (!requestedAt) return;
    const applied = lastApplied();
    if (applied && Date.parse(requestedAt) <= Date.parse(applied)) return;
    if (jobId === 'email-finder') {
      const python = path.join(REPO, 'workers', 'email-finder', '.venv', 'Scripts', 'python.exe');
      const script = path.join(REPO, 'workers', 'email-finder', 'scripts', 'reset_lookup_limits.py');
      const result = spawnSync(python, [script], { encoding: 'utf8', windowsHide: true });
      if (result.status === 0) {
        log(jobId, `daily quotas reset: ${(result.stdout || '').trim().split('\n')[0] || 'ok'}`);
      } else {
        log(jobId, `quota reset failed: ${(result.stderr || '').trim().split('\n')[0] || result.status}`);
        return; // try again on the next round rather than claiming it is done
      }
    }
    rememberApplied(requestedAt);
  };

  const ask = async () => {
    try {
      const answer = await post(env, `${jobId}/lease`, {
        host: 'pc',
        state,
        detail,
        ...(lastApplied() ? { quotaResetAppliedAt: lastApplied() } : {}),
      });
      // Apply the dashboard's reset as soon as it is seen: a scheduled run can
      // exit before the next round, and then the counters would never be zeroed.
      await applyReset(answer.quotaResetRequestedAt || null);
      rememberPlacement(jobId, answer.runOn);
      return answer;
    } catch (e) {
      // API unreachable: keep to the side the job last ran on.
      const runOn = lastPlacement(jobId);
      log(jobId, `jobs API unreachable (${e.message}); last placement ${runOn}`);
      return {
        run: runOn === 'pc',
        runOn,
        takenFrom: null,
        reason: 'API unreachable',
        offline: true,
      };
    }
  };
  const release = async (why) => {
    try {
      await post(env, `${jobId}/release`, { host: 'pc', state: 'stopped', detail: why });
    } catch (e) {
      log(jobId, `release failed (${e.message}); the lease runs out by itself in 5 minutes`);
    }
  };

  for (;;) {
    const holding = mode === 'job';
    const answer = await ask();
    const step = plan(answer, { holding, fallback: Boolean(job.pcWhileOnServer) });
    if (once) {
      console.log(JSON.stringify({ job: jobId, ...answer, step }));
      // Give back a lease this check took; never one a running copy already held.
      if (answer.run && !answer.offline && answer.reason !== 'Renewed.') {
        await release('Checked by hand (--once)');
      }
      return 0;
    }

    if (step === 'start') {
      if (mode === 'fallback') {
        proc.stop();
        proc = null;
      }
      if (answer.takenFrom === 'server') {
        log(jobId, 'fetching its progress from the server');
        const err = await pullState(config, jobId);
        if (err) {
          log(jobId, `could not fetch the progress from the server: ${err}`);
          state = 'error';
          detail = `Could not fetch its progress from the server: ${err}`;
          await release(detail);
          return 1;
        }
      }
      proc = new JobProcess(jobId, job, {}, env);
      proc.start();
      mode = 'job';
      state = 'running';
      detail = answer.takenFrom === 'server' ? 'Took it back from the server' : null;
      log(jobId, `started on the PC (${answer.reason})`);
    } else if (step === 'hand-over' || step === 'stop') {
      log(
        jobId,
        step === 'hand-over' ? 'switched to the server: stopping and handing over' : 'stopping',
      );
      proc.stop();
      proc = null;
      mode = null;
      let why = 'Stopped on the PC';
      if (step === 'hand-over') {
        const err = await pushState(config, jobId);
        why = err
          ? `Handed over without its progress (copy failed: ${err})`
          : 'Handed over to the server';
        log(jobId, why);
      }
      await release(why);
      if (!job.pcWhileOnServer || step === 'stop') return 0;
      state = 'standing-by';
      detail = why;
      continue;
    } else if (step === 'fallback') {
      if (mode !== 'fallback') {
        proc = new JobProcess(jobId, job, job.pcWhileOnServer.env || {}, env);
        proc.start();
        mode = 'fallback';
        state = 'standing-by';
        detail = 'On the server; the phone-only part runs on the PC';
        log(jobId, 'on the server: running the phone-only part here');
      }
    } else if (step === 'wait') {
      // Switched back to the PC, and the server is still stopping it: it lets go
      // within a minute or two, so wait here rather than until the next trigger.
      waits += 1;
      if (waits > 30) {
        log(jobId, `gave up waiting: ${answer.reason}`);
        return 0;
      }
      if (waits === 1) log(jobId, answer.reason);
      state = 'waiting';
      detail = answer.reason;
      await sleep(30_000);
      continue;
    } else if (step === 'stand-by') {
      log(jobId, `not running on the PC: ${answer.reason}`);
      try {
        await post(env, `${jobId}/release`, {
          host: 'pc',
          state: 'standing-by',
          detail: answer.reason,
        });
      } catch {
        // Only a status line.
      }
      return 0;
    }

    // Wait a minute, watching the job.
    for (let waited = 0; waited < RENEW_MS; waited += 2000) {
      await sleep(2000);
      if (proc && !proc.running()) break;
    }
    if (proc && !proc.running()) {
      const code = proc.exit ?? 0;
      const why =
        mode === 'job' ? `Finished (exit code ${code})` : `Phone-only part exited (code ${code})`;
      log(jobId, why);
      if (mode === 'job') await release(why);
      return code === 0 ? 0 : 1;
    }
  }
}

if (require.main === module) {
  main().then(
    (code) => process.exit(code ?? 0),
    (e) => {
      console.error(e);
      process.exit(1);
    },
  );
}

module.exports = {
  parseEnv,
  loadEnv,
  apiBase,
  stateEntries,
  folderMembers,
  statePaths,
  excludes,
  plan,
};
