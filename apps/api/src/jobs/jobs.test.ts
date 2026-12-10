import { BadRequestException } from '@nestjs/common';
import { JOB_CATALOG, JOB_LEASE_MS } from '@pstn-twilio/shared';
import { describe, expect, it } from 'vitest';

import type { PrismaService } from '../prisma/prisma.service';

import { JobsService } from './jobs.service';
import { decideLease, parseLease, releaseLease, type StoredLease } from './lease';

const T0 = new Date('2026-12-09T22:00:00.000Z');
const at = (ms: number) => new Date(T0.getTime() + ms);

describe('job leases', () => {
  it('goes only to the host the switch names', () => {
    const d = decideLease(null, 'pc', 'server', T0);
    expect(d.granted).toBe(false);
    expect(d.reason).toBe('Switched to the server.');
  });

  it('starts a free job and renews it for its holder', () => {
    const first = decideLease(null, 'pc', 'pc', T0);
    expect(first).toMatchObject({ granted: true, takenFrom: null, reason: 'Started.' });
    expect(first.next).toEqual({
      host: 'pc',
      until: at(JOB_LEASE_MS).toISOString(),
      prev: null,
    });
    const renewed = decideLease(first.next, 'pc', 'pc', at(60_000));
    expect(renewed.granted).toBe(true);
    expect(renewed.next.until).toBe(at(60_000 + JOB_LEASE_MS).toISOString());
  });

  it('waits while the other host still holds it, then takes it over from that host', () => {
    const pcHolds: StoredLease = { host: 'pc', until: at(JOB_LEASE_MS).toISOString(), prev: null };
    const waiting = decideLease(pcHolds, 'server', 'server', at(60_000));
    expect(waiting.granted).toBe(false);
    expect(waiting.reason).toMatch(/^Waiting for the PC to stop it/);

    // The PC let go (it handed its progress over first).
    const released = releaseLease(pcHolds, 'pc')!;
    expect(released).toEqual({ host: null, until: null, prev: 'pc' });
    const taken = decideLease(released, 'server', 'server', at(90_000));
    expect(taken).toMatchObject({ granted: true, takenFrom: 'pc' });
    expect(taken.reason).toBe('Taken over from the PC.');
  });

  it('takes over a lease its holder stopped renewing', () => {
    const lapsed: StoredLease = { host: 'pc', until: at(-1).toISOString(), prev: 'server' };
    const d = decideLease(lapsed, 'server', 'server', T0);
    expect(d).toMatchObject({ granted: true, takenFrom: 'pc' });
    expect(d.next.prev).toBe('pc');
  });

  it('restarts on the same host without a takeover', () => {
    const d = decideLease({ host: null, until: null, prev: 'server' }, 'server', 'server', T0);
    expect(d).toMatchObject({ granted: true, takenFrom: null, reason: 'Started.' });
  });

  it('lets only the holder release it', () => {
    expect(releaseLease({ host: 'pc', until: T0.toISOString(), prev: null }, 'server')).toBeNull();
    expect(releaseLease(null, 'pc')).toBeNull();
  });

  it('reads stored values defensively', () => {
    expect(parseLease({ host: 'mars', until: 5, prev: 'pc' })).toEqual({
      host: null,
      until: null,
      prev: 'pc',
    });
    expect(parseLease(null)).toEqual({ host: null, until: null, prev: null });
  });
});

/** app_settings in memory, enough for the service's queries. */
function fakePrisma() {
  const rows = new Map<string, { value: unknown; updatedBy: string }>();
  const tx = {
    appSetting: {
      upsert: async ({ where, create, update }: any) => {
        const old = rows.get(where.key);
        rows.set(
          where.key,
          old ? { ...update } : { value: create.value, updatedBy: create.updatedBy },
        );
      },
      findMany: async ({ where }: any) =>
        [...rows.entries()]
          .filter(([key]) => key.startsWith(where.key.startsWith))
          .map(([key, r]) => ({ key, value: JSON.parse(JSON.stringify(r.value)) })),
    },
    // INSERT … ON CONFLICT DO NOTHING (key, json, user)
    $executeRaw: async (_s: TemplateStringsArray, key: string, json: string, user: string) => {
      if (!rows.has(key)) rows.set(key, { value: JSON.parse(json), updatedBy: user });
      return 1;
    },
    // SELECT [key,] value … WHERE key = / IN (…) FOR UPDATE
    $queryRaw: async (_s: TemplateStringsArray, ...keys: string[]) =>
      keys
        .filter((key) => rows.has(key))
        .map((key) => ({ key, value: JSON.parse(JSON.stringify(rows.get(key)!.value)) })),
  };
  const prisma = {
    ...tx,
    user: { findFirst: async () => ({ id: 'owner-1' }) },
    $transaction: async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx),
  };
  return { prisma: prisma as unknown as PrismaService, rows };
}

describe('JobsService', () => {
  it('lists every job on the PC until switched', async () => {
    const { prisma } = fakePrisma();
    const list = await new JobsService(prisma).list(T0);
    expect(list.jobs.map((j) => j.id)).toEqual(JOB_CATALOG.map((j) => j.id));
    expect(list.jobs.every((j) => j.runOn === 'pc')).toBe(true);
    expect(list.server).toBeNull();
  });

  it('hands a job from the PC to the server, one host at a time', async () => {
    const { prisma } = fakePrisma();
    const jobs = new JobsService(prisma);

    expect(await jobs.lease('maps-refresh', { host: 'pc', state: 'running' }, T0)).toMatchObject({
      run: true,
      runOn: 'pc',
    });
    expect(
      await jobs.lease('maps-refresh', { host: 'server', state: 'standing-by' }, at(1000)),
    ).toMatchObject({ run: false, runOn: 'pc' });

    const placed = await jobs.setPlacement('owner-1', 'maps-refresh', 'server', at(2000));
    expect(placed.jobs.find((j) => j.id === 'maps-refresh')!.runOn).toBe('server');

    // The PC is told to stop; the server waits for it.
    expect(
      await jobs.lease('maps-refresh', { host: 'pc', state: 'running' }, at(3000)),
    ).toMatchObject({ run: false, runOn: 'server', reason: 'Switched to the server.' });
    expect(
      await jobs.lease('maps-refresh', { host: 'server', state: 'waiting' }, at(4000)),
    ).toMatchObject({ run: false });

    expect(
      await jobs.release(
        'maps-refresh',
        { host: 'pc', state: 'stopped', detail: 'handed over' },
        at(5000),
      ),
    ).toEqual({ released: true });
    expect(
      await jobs.lease(
        'maps-refresh',
        { host: 'server', state: 'running', memAvailableMb: 4100, memTotalMb: 7740 },
        at(6000),
      ),
    ).toMatchObject({ run: true, takenFrom: 'pc' });

    const list = await jobs.list(at(7000));
    const maps = list.jobs.find((j) => j.id === 'maps-refresh')!;
    expect(maps.lease).toMatchObject({ host: 'server', prev: 'pc' });
    expect(maps.hosts).toEqual([
      { host: 'pc', state: 'stopped', detail: 'handed over', at: at(5000).toISOString() },
      { host: 'server', state: 'running', detail: null, at: at(6000).toISOString() },
    ]);
    expect(list.server).toEqual({
      memAvailableMb: 4100,
      memTotalMb: 7740,
      at: at(6000).toISOString(),
    });
    // Other jobs are untouched.
    expect(list.jobs.find((j) => j.id === 'opening-hours')!.runOn).toBe('pc');
  });

  it('keeps phone jobs on the PC', async () => {
    const { prisma } = fakePrisma();
    await expect(
      new JobsService(prisma).setPlacement('owner-1', 'ig-dms', 'server', T0),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('shows a lapsed lease as free', async () => {
    const { prisma } = fakePrisma();
    const jobs = new JobsService(prisma);
    await jobs.lease('opening-hours', { host: 'pc', state: 'running' }, T0);
    const later = await jobs.list(at(JOB_LEASE_MS + 1));
    expect(later.jobs.find((j) => j.id === 'opening-hours')!.lease).toEqual({
      host: null,
      until: null,
      prev: 'pc',
    });
  });
});
