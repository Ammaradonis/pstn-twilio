import { Injectable, NotFoundException, BadRequestException } from '@nestjs/common';
import { Prisma, UserRole } from '@prisma/client';
import {
  isPhoneJob,
  JOB_CATALOG,
  JOB_HOSTS,
  jobCatalogEntry,
  PHONE_JOB_IDS,
  type JobDto,
  type JobHost,
  type JobHostStatusDto,
  type JobLeaseRequestDto,
  type JobLeaseResultDto,
  type JobQuotaResetDto,
  type JobReleaseRequestDto,
  type JobRunState,
  type JobsDto,
} from '@pstn-twilio/shared';

import { PrismaService } from '../prisma/prisma.service';

import { decideLease, parseLease, releaseLease, type StoredLease } from './lease';

/**
 * Where the PC's background jobs run, kept in app_settings (no table of its own):
 *
 * - `jobs.placement`         { [job]: { runOn, at } }   the dashboard's switches
 * - `jobs.lease.<job>`       { host, until, prev }      who may run it now
 * - `jobs.status.<job>.<host>` { state, detail, at }    what each runner last said
 * - `jobs.server`            { memAvailableMb, memTotalMb, at }
 * - `jobs.phone`             { [job]: false }           the A20e switches (on unless false)
 * - `jobs.quota-reset`       { requestedAt, applied }   the one reset switch, and who applied it
 */
const PLACEMENT_KEY = 'jobs.placement';
const SERVER_KEY = 'jobs.server';
const PHONE_KEY = 'jobs.phone';
const RESET_KEY = 'jobs.quota-reset';
const leaseKey = (job: string) => `jobs.lease.${job}`;
const statusKey = (job: string, host: JobHost) => `jobs.status.${job}.${host}`;

const RUN_STATES: readonly JobRunState[] = [
  'running',
  'standing-by',
  'waiting',
  'stopped',
  'error',
];

type Placement = Record<string, { runOn: JobHost; at: string }>;

function parsePhoneFlags(value: unknown): Record<string, boolean> {
  if (!value || typeof value !== 'object') return {};
  const out: Record<string, boolean> = {};
  for (const [job, on] of Object.entries(value as Record<string, unknown>)) {
    if (typeof on === 'boolean') out[job] = on;
  }
  return out;
}

function parseQuotaReset(value: unknown): JobQuotaResetDto {
  if (!value || typeof value !== 'object') return { requestedAt: null, applied: [] };
  const raw = value as { requestedAt?: unknown; applied?: unknown };
  const applied: { host: JobHost; at: string }[] = [];
  const stored = (raw.applied ?? {}) as Record<string, unknown>;
  for (const host of JOB_HOSTS) {
    const at = stored[host];
    if (typeof at === 'string' && at) applied.push({ host, at });
  }
  return {
    requestedAt: typeof raw.requestedAt === 'string' && raw.requestedAt ? raw.requestedAt : null,
    applied,
  };
}

function parsePlacement(value: unknown): Placement {
  if (!value || typeof value !== 'object') return {};
  const out: Placement = {};
  for (const [job, entry] of Object.entries(value as Record<string, unknown>)) {
    const e = entry as { runOn?: unknown; at?: unknown } | null;
    if (e && (e.runOn === 'pc' || e.runOn === 'server')) {
      out[job] = { runOn: e.runOn, at: typeof e.at === 'string' ? e.at : '' };
    }
  }
  return out;
}

function clean(text: string | null | undefined): string | null {
  const t = (text ?? '').replace(/\s+/g, ' ').trim();
  return t ? t.slice(0, 300) : null;
}

@Injectable()
export class JobsService {
  private ownerId: string | null = null;

  constructor(private readonly prisma: PrismaService) {}

  /** app_settings rows need a user; runner writes are recorded against the owner. */
  private async owner(): Promise<string> {
    if (this.ownerId) return this.ownerId;
    const owner = await this.prisma.user.findFirst({
      where: { role: UserRole.OWNER },
      orderBy: { createdAt: 'asc' },
      select: { id: true },
    });
    if (!owner) throw new NotFoundException('No owner account exists.');
    this.ownerId = owner.id;
    return owner.id;
  }

  private async put(
    tx: Prisma.TransactionClient | PrismaService,
    key: string,
    value: Prisma.InputJsonValue,
    userId: string,
  ): Promise<void> {
    await tx.appSetting.upsert({
      where: { key },
      create: { key, value, updatedBy: userId },
      update: { value, updatedBy: userId },
    });
  }

  private runOnOf(placement: Placement, job: string): JobHost {
    const entry = jobCatalogEntry(job);
    if (!entry?.serverCapable) return 'pc';
    return placement[job]?.runOn ?? 'pc';
  }

  async list(now = new Date()): Promise<JobsDto> {
    const rows = await this.prisma.appSetting.findMany({
      where: { key: { startsWith: 'jobs.' } },
      select: { key: true, value: true },
    });
    const byKey = new Map(rows.map((r) => [r.key, r.value as unknown]));
    const placement = parsePlacement(byKey.get(PLACEMENT_KEY));
    const phoneFlags = parsePhoneFlags(byKey.get(PHONE_KEY));
    const jobs: JobDto[] = JOB_CATALOG.map((entry) => {
      const hosts: JobHostStatusDto[] = [];
      for (const host of JOB_HOSTS) {
        const raw = byKey.get(statusKey(entry.id, host)) as
          | { state?: unknown; detail?: unknown; at?: unknown }
          | undefined;
        if (!raw || typeof raw.at !== 'string') continue;
        hosts.push({
          host,
          state: RUN_STATES.includes(raw.state as JobRunState)
            ? (raw.state as JobRunState)
            : 'error',
          detail: typeof raw.detail === 'string' ? raw.detail : null,
          at: raw.at,
        });
      }
      const lease = parseLease(byKey.get(leaseKey(entry.id)));
      const liveLease =
        lease.host && lease.until && Date.parse(lease.until) > now.getTime()
          ? lease
          : { ...lease, host: null, until: null, prev: lease.host ?? lease.prev };
      return {
        ...entry,
        runOn: this.runOnOf(placement, entry.id),
        placedAt: placement[entry.id]?.at || null,
        lease: liveLease,
        hosts,
        phoneOn: !isPhoneJob(entry.id) || phoneFlags[entry.id] !== false,
      };
    });
    const server = byKey.get(SERVER_KEY) as
      | { memAvailableMb?: unknown; memTotalMb?: unknown; at?: unknown }
      | undefined;
    return {
      jobs,
      server:
        server &&
        typeof server.memAvailableMb === 'number' &&
        typeof server.memTotalMb === 'number' &&
        typeof server.at === 'string'
          ? { memAvailableMb: server.memAvailableMb, memTotalMb: server.memTotalMb, at: server.at }
          : null,
      quotaReset: parseQuotaReset(byKey.get(RESET_KEY)),
    };
  }

  /** The dashboard's switch. */
  async setPlacement(
    userId: string,
    job: string,
    runOn: JobHost,
    now = new Date(),
  ): Promise<JobsDto> {
    const entry = jobCatalogEntry(job);
    if (!entry) throw new NotFoundException(`Unknown job ${job}.`);
    if (runOn !== 'pc' && runOn !== 'server')
      throw new BadRequestException('runOn must be pc or server.');
    if (runOn === 'server' && !entry.serverCapable) {
      throw new BadRequestException(
        `${entry.name} can only run on the PC: ${entry.pcOnlyReason ?? ''}`,
      );
    }
    await this.prisma.$transaction(async (tx) => {
      await this.ensure(tx, PLACEMENT_KEY, {}, userId);
      const rows = await tx.$queryRaw<{ value: unknown }[]>`
        SELECT value FROM app_settings WHERE key = ${PLACEMENT_KEY} FOR UPDATE`;
      const placement = parsePlacement(rows[0]?.value);
      placement[job] = { runOn, at: now.toISOString() };
      await this.put(tx, PLACEMENT_KEY, placement, userId);
    });
    return this.list(now);
  }

  /** The A20e switch: may the PC use the phone for this job? */
  async setPhone(userId: string, job: string, on: boolean, now = new Date()): Promise<JobsDto> {
    const entry = jobCatalogEntry(job);
    if (!entry) throw new NotFoundException(`Unknown job ${job}.`);
    if (!isPhoneJob(job)) {
      throw new BadRequestException(`${entry.name} does not use the Galaxy A20e.`);
    }
    await this.prisma.$transaction(async (tx) => {
      await this.ensure(tx, PHONE_KEY, {}, userId);
      const rows = await tx.$queryRaw<{ value: unknown }[]>`
        SELECT value FROM app_settings WHERE key = ${PHONE_KEY} FOR UPDATE`;
      const flags = parsePhoneFlags(rows[0]?.value);
      flags[job] = on;
      await this.put(tx, PHONE_KEY, flags, userId);
    });
    return this.list(now);
  }

  /**
   * The one "Reset daily quotas" switch. The API cannot reach a runner's
   * counters (they live in the PC's SQLite and in each container's state), so it
   * records the request; every host applies it on its next lease and reports
   * back, and the dashboard shows who has.
   */
  async resetQuotas(userId: string, now = new Date()): Promise<JobsDto> {
    await this.put(this.prisma, RESET_KEY, { requestedAt: now.toISOString(), applied: {} }, userId);
    return this.list(now);
  }

  /** A host says it applied the reset at `at`; only counted when it is that reset. */
  private async noteQuotaReset(host: JobHost, at: Date, userId: string): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<{ value: unknown }[]>`
        SELECT value FROM app_settings WHERE key = ${RESET_KEY} FOR UPDATE`;
      if (!rows[0]) return;
      const current = parseQuotaReset(rows[0].value);
      if (!current.requestedAt) return;
      if (at.getTime() < Date.parse(current.requestedAt)) return;
      const applied: Record<string, string> = {};
      for (const entry of current.applied) applied[entry.host] = entry.at;
      applied[host] = at.toISOString();
      await this.put(tx, RESET_KEY, { requestedAt: current.requestedAt, applied }, userId);
    });
  }

  /** The A20e switches, as the PC worker polls them (owner token). */
  async phoneSwitches(): Promise<Record<string, boolean>> {
    const row = await this.prisma.appSetting.findUnique({ where: { key: PHONE_KEY } });
    const flags = parsePhoneFlags(row?.value);
    const out: Record<string, boolean> = {};
    for (const job of PHONE_JOB_IDS) out[job] = flags[job] !== false;
    return out;
  }

  private async ensure(
    tx: Prisma.TransactionClient,
    key: string,
    value: Prisma.InputJsonValue,
    userId: string,
  ): Promise<void> {
    await tx.$executeRaw`
      INSERT INTO app_settings (key, value, updated_by, updated_at)
      VALUES (${key}, ${JSON.stringify(value)}::jsonb, ${userId}, now())
      ON CONFLICT (key) DO NOTHING`;
  }

  private async report(
    job: string,
    host: JobHost,
    state: JobRunState,
    detail: string | null,
    userId: string,
    now: Date,
  ): Promise<void> {
    await this.put(
      this.prisma,
      statusKey(job, host),
      { state, detail, at: now.toISOString() },
      userId,
    );
  }

  private validate(
    job: string,
    host: unknown,
    state: unknown,
  ): { host: JobHost; state: JobRunState } {
    if (!jobCatalogEntry(job)) throw new NotFoundException(`Unknown job ${job}.`);
    if (host !== 'pc' && host !== 'server')
      throw new BadRequestException('host must be pc or server.');
    if (!RUN_STATES.includes(state as JobRunState)) throw new BadRequestException('Unknown state.');
    return { host, state: state as JobRunState };
  }

  /** A runner asks to run (or keep running) a job, and says how it is doing. */
  async lease(job: string, body: JobLeaseRequestDto, now = new Date()): Promise<JobLeaseResultDto> {
    const { host, state } = this.validate(job, body.host, body.state);
    const userId = await this.owner();
    if (body.quotaResetAppliedAt) {
      const applied = new Date(body.quotaResetAppliedAt);
      if (Number.isFinite(applied.getTime())) await this.noteQuotaReset(host, applied, userId);
    }
    const result = await this.prisma.$transaction(async (tx) => {
      await this.ensure(tx, leaseKey(job), { host: null, until: null, prev: null }, userId);
      const rows = await tx.$queryRaw<{ key: string; value: unknown }[]>`
        SELECT key, value FROM app_settings
        WHERE key IN (${leaseKey(job)}, ${PLACEMENT_KEY}, ${RESET_KEY}) FOR UPDATE`;
      const stored = parseLease(rows.find((r) => r.key === leaseKey(job))?.value);
      const placement = parsePlacement(rows.find((r) => r.key === PLACEMENT_KEY)?.value);
      const runOn = this.runOnOf(placement, job);
      const decision = decideLease(stored, host, runOn, now);
      if (decision.granted) {
        await this.put(
          tx,
          leaseKey(job),
          decision.next as unknown as Prisma.InputJsonValue,
          userId,
        );
      }
      const quotaReset = parseQuotaReset(rows.find((r) => r.key === RESET_KEY)?.value);
      return { decision, runOn, quotaResetRequestedAt: quotaReset.requestedAt };
    });
    await this.report(job, host, state, clean(body.detail), userId, now);
    if (
      host === 'server' &&
      typeof body.memAvailableMb === 'number' &&
      typeof body.memTotalMb === 'number'
    ) {
      await this.put(
        this.prisma,
        SERVER_KEY,
        {
          memAvailableMb: Math.round(body.memAvailableMb),
          memTotalMb: Math.round(body.memTotalMb),
          at: now.toISOString(),
        },
        userId,
      );
    }
    return {
      run: result.decision.granted,
      runOn: result.runOn,
      takenFrom: result.decision.takenFrom,
      reason: result.decision.reason,
      quotaResetRequestedAt: result.quotaResetRequestedAt,
    };
  }

  /** A runner stopped the job (it ended, or the switch moved it). */
  async release(
    job: string,
    body: JobReleaseRequestDto,
    now = new Date(),
  ): Promise<{ released: boolean }> {
    const { host, state } = this.validate(job, body.host, body.state);
    const userId = await this.owner();
    const released = await this.prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<{ value: unknown }[]>`
        SELECT value FROM app_settings WHERE key = ${leaseKey(job)} FOR UPDATE`;
      const next = releaseLease(rows[0] ? (parseLease(rows[0].value) as StoredLease) : null, host);
      if (!next) return false;
      await this.put(tx, leaseKey(job), next as unknown as Prisma.InputJsonValue, userId);
      return true;
    });
    await this.report(job, host, state, clean(body.detail), userId, now);
    return { released };
  }
}
