/* eslint-disable @typescript-eslint/no-explicit-any */
import { randomUUID } from 'node:crypto';

import type { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';

import type { PrismaService } from '../../prisma/prisma.service';
import type { RedisService } from '../../redis/redis.service';
import { SignalwireAuditService } from '../signalwire-audit.service';
import { SignalwireCallsService } from '../signalwire-calls.service';
import { SignalwireDevicesService } from '../signalwire-devices.service';
import { SignalwireIdentityService } from '../signalwire-identity.service';
import { SignalwireIntentsService } from '../signalwire-intents.service';
import { SignalwireRealtime } from '../signalwire-realtime';
import { SignalwireStatusService } from '../signalwire-status.service';
import { SignalwireConfig } from '../signalwire.config';

/**
 * Test-only, in-memory stand-in for the Prisma client, covering exactly the operations
 * the SignalWire services use. Every operation runs synchronously inside its promise, so
 * a compare-and-set `updateMany` is atomic here just as it is in Postgres, and a race
 * between two `authorizeSwitchCall` calls is a real race against the same rows.
 *
 * Never imported by production code (signalwire-preservation.test.ts checks).
 */

type Row = Record<string, any>;

const UNIQUE: Record<string, string[]> = {
  signalwireSipCredential: ['username'],
  signalwireCallerId: ['e164'],
  signalwireCallIntent: ['consumedByCallUuid'],
  signalwireCall: ['fsCallUuid', 'intentId'],
  signalwireCallEvent: ['dedupeKey'],
  signalwireSuppression: ['e164'],
  signalwireRecording: ['storageKey'],
};

const PRIMARY: Record<string, string> = {
  signalwireAccess: 'userId',
  signalwireSettings: 'userId',
  signalwireComponentStatus: 'component',
  doNotCallNumber: 'e164',
};

function defaults(model: string, now: Date): Row {
  switch (model) {
    case 'signalwireDevice':
      return {
        provider: 'SIGNALWIRE',
        platform: null,
        userAgent: null,
        linkState: null,
        lastSeenAt: now,
        lastRegisteredAt: null,
        revokedAt: null,
      };
    case 'signalwireSipCredential':
      return { revokedAt: null, rotatedFromId: null, lastUsedAt: null };
    case 'signalwireCallerId':
      return {
        provider: 'SIGNALWIRE',
        userId: null,
        label: null,
        providerResourceId: null,
        gatewayName: null,
        verifiedAt: null,
        active: true,
      };
    case 'signalwireCallIntent':
      return {
        kind: 'pstn',
        callerIdId: null,
        callerIdE164: null,
        destinationE164: null,
        recordCall: false,
        consumedAt: null,
        consumedByCallUuid: null,
        rejectedReason: null,
      };
    case 'signalwireCall':
      return {
        provider: 'SIGNALWIRE',
        fsBridgeUuid: null,
        providerCallId: null,
        intentId: null,
        userId: null,
        deviceId: null,
        status: 'CREATED',
        statusRank: 0,
        statusSource: 'API',
        fromE164: null,
        toE164: null,
        callerIdE164: null,
        destinationE164: null,
        gatewayName: null,
        authorizedAt: null,
        startedAt: null,
        ringingAt: null,
        earlyMediaAt: null,
        answeredAt: null,
        endedAt: null,
        durationSeconds: null,
        billableSeconds: null,
        hangupCause: null,
        sipResponseCode: null,
        sipReason: null,
        sipDisposition: null,
        outcomeCategory: null,
        codecBrowser: null,
        codecCarrier: null,
        transcoded: null,
        recordingId: null,
        providerCost: null,
        providerCurrency: null,
        reconciliationStatus: 'PENDING',
      };
    case 'signalwireCallEvent':
      return {
        callId: null,
        fsCallUuid: null,
        occurredAt: null,
        receivedAt: now,
        applied: false,
        ignoredReason: null,
      };
    case 'signalwireFsCommand':
      return {
        fsCallUuid: null,
        status: 'PENDING',
        attempts: 0,
        claimedAt: null,
        completedAt: null,
        result: null,
        error: null,
      };
    case 'signalwireSettings':
      return {
        doNotDisturb: false,
        ringSeconds: 25,
        defaultCallerIdId: null,
        recordingEnabled: false,
        voicemailEnabled: false,
      };
    case 'signalwireAccess':
      return { enabled: true, grantedBy: null, note: null };
    default:
      return {};
  }
}

function same(a: unknown, b: unknown): boolean {
  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
  return a === b;
}

function cmp(a: any, b: any): number {
  const x = a instanceof Date ? a.getTime() : a;
  const y = b instanceof Date ? b.getTime() : b;
  if (x === y) return 0;
  if (x === null || x === undefined) return -1;
  if (y === null || y === undefined) return 1;
  return x < y ? -1 : 1;
}

export class FakePrisma {
  readonly tables = new Map<string, Row[]>();
  private readonly proxies = new Map<string, unknown>();

  constructor() {
    return new Proxy(this, {
      get: (target, prop: string) => {
        if (prop in target) return (target as any)[prop];
        if (!target.proxies.has(prop)) target.proxies.set(prop, target.model(prop));
        return target.proxies.get(prop);
      },
    });
  }

  table(model: string): Row[] {
    if (!this.tables.has(model)) this.tables.set(model, []);
    return this.tables.get(model)!;
  }

  async $transaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
    return fn(this);
  }

  async $queryRaw(): Promise<unknown> {
    return [{ '?column?': 1 }];
  }

  matches(model: string, row: Row, where: Row | undefined): boolean {
    if (!where) return true;
    for (const [key, cond] of Object.entries(where)) {
      if (cond === undefined) continue;
      if (key === 'OR') {
        if (!(cond as Row[]).some((w) => this.matches(model, row, w))) return false;
        continue;
      }
      if (key === 'AND') {
        if (!(cond as Row[]).every((w) => this.matches(model, row, w))) return false;
        continue;
      }
      if (key === 'events' && model === 'signalwireCall') {
        const events = this.table('signalwireCallEvent').filter((e) => e.callId === row.id);
        if (cond.none && events.some((e) => this.matches('signalwireCallEvent', e, cond.none)))
          return false;
        continue;
      }
      const value = row[key];
      if (cond !== null && typeof cond === 'object' && !(cond instanceof Date)) {
        const keys = Object.keys(cond);
        const isOperator = keys.every((k) =>
          ['in', 'notIn', 'gt', 'gte', 'lt', 'lte', 'not', 'contains', 'mode', 'equals'].includes(
            k,
          ),
        );
        if (!isOperator) {
          // composite unique key, e.g. userId_e164: { userId, e164 }
          if (!this.matches(model, row, cond)) return false;
          continue;
        }
        if ('equals' in cond && !same(value, cond.equals)) return false;
        if ('in' in cond && !cond.in.some((v: unknown) => same(v, value))) return false;
        if ('notIn' in cond && cond.notIn.some((v: unknown) => same(v, value))) return false;
        if ('not' in cond && same(value, cond.not)) return false;
        if ('gt' in cond && !(value !== null && value !== undefined && cmp(value, cond.gt) > 0))
          return false;
        if ('gte' in cond && !(value !== null && value !== undefined && cmp(value, cond.gte) >= 0))
          return false;
        if ('lt' in cond && !(value !== null && value !== undefined && cmp(value, cond.lt) < 0))
          return false;
        if ('lte' in cond && !(value !== null && value !== undefined && cmp(value, cond.lte) <= 0))
          return false;
        if ('contains' in cond) {
          const hay = String(value ?? '');
          const needle = String(cond.contains);
          if (
            cond.mode === 'insensitive'
              ? !hay.toLowerCase().includes(needle.toLowerCase())
              : !hay.includes(needle)
          )
            return false;
        }
        continue;
      }
      if (cond === null ? value !== null && value !== undefined : !same(value, cond)) return false;
    }
    return true;
  }

  private applyData(row: Row, data: Row): void {
    for (const [key, value] of Object.entries(data)) {
      if (value === undefined) continue;
      if (
        value !== null &&
        typeof value === 'object' &&
        !(value instanceof Date) &&
        'increment' in value
      ) {
        row[key] = (row[key] ?? 0) + value.increment;
      } else {
        row[key] = value;
      }
    }
    if ('updatedAt' in row || row.createdAt) row.updatedAt = new Date();
  }

  private assertUnique(model: string, row: Row, ignore?: Row): void {
    for (const field of UNIQUE[model] ?? []) {
      if (row[field] === null || row[field] === undefined) continue;
      const clash = this.table(model).find(
        (other) => other !== ignore && other !== row && same(other[field], row[field]),
      );
      if (clash) {
        throw new Prisma.PrismaClientKnownRequestError(`Unique constraint failed on ${field}`, {
          code: 'P2002',
          clientVersion: 'fake',
          meta: { target: [field] },
        });
      }
    }
  }

  private withInclude(model: string, row: Row | undefined, include?: Row): Row | null {
    if (!row) return null;
    const copy = { ...row };
    if (include?.device && model === 'signalwireSipCredential') {
      copy.device = this.table('signalwireDevice').find((d) => d.id === row.deviceId) ?? null;
    }
    return copy;
  }

  private sort(rows: Row[], orderBy: any): Row[] {
    if (!orderBy) return rows;
    const orders = Array.isArray(orderBy) ? orderBy : [orderBy];
    return [...rows].sort((a, b) => {
      for (const order of orders) {
        const [field, dir] = Object.entries(order)[0] as [string, any];
        const direction = typeof dir === 'string' ? dir : dir.sort;
        const nullsLast = typeof dir === 'object' && dir.nulls === 'last';
        const av = a[field];
        const bv = b[field];
        if (nullsLast && (av === null) !== (bv === null)) return av === null ? 1 : -1;
        const result = cmp(av, bv);
        if (result !== 0) return direction === 'desc' ? -result : result;
      }
      return 0;
    });
  }

  private model(name: string) {
    const primary = PRIMARY[name] ?? 'id';
    const find = (where: Row) => this.table(name).find((row) => this.matches(name, row, where));
    const create = (data: Row): Row => {
      const now = new Date();
      const row: Row = { ...defaults(name, now), createdAt: now, updatedAt: now };
      if (primary === 'id') row.id = randomUUID();
      this.applyData(row, data);
      if (data.id) row.id = data.id;
      this.assertUnique(name, row);
      if (primary !== 'id' && this.table(name).some((r) => r[primary] === row[primary])) {
        throw new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
          code: 'P2002',
          clientVersion: 'fake',
        });
      }
      this.table(name).push(row);
      return row;
    };
    return {
      findUnique: async (args: Row) => this.withInclude(name, find(args.where), args.include),
      findFirst: async (args: Row = {}) =>
        this.withInclude(
          name,
          this.sort(
            this.table(name).filter((r) => this.matches(name, r, args.where)),
            args.orderBy,
          )[0],
          args.include,
        ),
      findMany: async (args: Row = {}) => {
        let rows = this.sort(
          this.table(name).filter((r) => this.matches(name, r, args.where)),
          args.orderBy,
        );
        if (args.cursor) {
          const index = rows.findIndex((r) => this.matches(name, r, args.cursor));
          rows = index >= 0 ? rows.slice(index) : rows;
        }
        if (args.skip) rows = rows.slice(args.skip);
        if (args.take) rows = rows.slice(0, args.take);
        return rows.map((r) => this.withInclude(name, r, args.include));
      },
      count: async (args: Row = {}) =>
        this.table(name).filter((r) => this.matches(name, r, args.where)).length,
      create: async (args: Row) => ({ ...create(args.data) }),
      update: async (args: Row) => {
        const row = find(args.where);
        if (!row) {
          throw new Prisma.PrismaClientKnownRequestError('Record not found', {
            code: 'P2025',
            clientVersion: 'fake',
          });
        }
        const next = { ...row };
        this.applyData(next, args.data);
        this.assertUnique(name, next, row);
        Object.assign(row, next);
        return { ...row };
      },
      updateMany: async (args: Row) => {
        const rows = this.table(name).filter((r) => this.matches(name, r, args.where));
        for (const row of rows) this.applyData(row, args.data);
        return { count: rows.length };
      },
      upsert: async (args: Row) => {
        const row = find(args.where);
        if (row) {
          this.applyData(row, args.update);
          return { ...row };
        }
        return { ...create(args.create) };
      },
      delete: async (args: Row) => {
        const table = this.table(name);
        const index = table.findIndex((r) => this.matches(name, r, args.where));
        if (index < 0)
          throw new Prisma.PrismaClientKnownRequestError('Record not found', {
            code: 'P2025',
            clientVersion: 'fake',
          });
        return table.splice(index, 1)[0];
      },
      deleteMany: async (args: Row = {}) => {
        const table = this.table(name);
        const keep = table.filter((r) => !this.matches(name, r, args.where));
        const count = table.length - keep.length;
        this.tables.set(name, keep);
        return { count };
      },
    };
  }
}

export class FakeRedis {
  readonly store = new Map<string, string>();
  readonly client = {
    get: async (key: string) => this.store.get(key) ?? null,
    set: async (key: string, value: string, ...args: unknown[]) => {
      if (args.includes('NX') && this.store.has(key)) return null;
      this.store.set(key, value);
      return 'OK';
    },
  };
  async ping(): Promise<'PONG'> {
    return 'PONG';
  }
}

export const TEST_SECRET = 'x'.repeat(48);

export function signalwireTestEnv(overrides: Record<string, string> = {}): Record<string, string> {
  return {
    SIGNALWIRE_PLATFORM_ENABLED: 'true',
    SIGNALWIRE_WSS_URL: 'wss://sip-signalwire.example.test:7443',
    SIGNALWIRE_SIP_DOMAIN: 'sip-signalwire.example.test',
    SIGNALWIRE_FS_SHARED_SECRET: TEST_SECRET,
    SIGNALWIRE_TURN_SECRET: 'y'.repeat(48),
    SIGNALWIRE_TURN_URLS: 'turn:turn-signalwire.example.test:3478?transport=udp',
    SIGNALWIRE_STUN_URLS: 'stun:turn-signalwire.example.test:3478',
    JWT_SECRET: 'jwt-test-secret-that-is-long-enough-000000',
    ...overrides,
  };
}

export function signalwireTestConfig(
  env: Record<string, string> = signalwireTestEnv(),
): SignalwireConfig {
  return new SignalwireConfig({ get: (name: string) => env[name] } as unknown as ConfigService);
}

/** The service graph wired by hand around the fakes. */
export function buildSignalwireServices(env: Record<string, string> = signalwireTestEnv()) {
  const prisma = new FakePrisma();
  const redis = new FakeRedis();
  const config = signalwireTestConfig(env);
  const db = prisma as unknown as PrismaService;
  const realtime = new SignalwireRealtime();
  const audit = new SignalwireAuditService(db);
  const identity = new SignalwireIdentityService(db, config);
  const status = new SignalwireStatusService(db);
  const devices = new SignalwireDevicesService(db, config, audit, identity, realtime);
  const calls = new SignalwireCallsService(
    db,
    redis as unknown as RedisService,
    realtime,
    audit,
    status,
  );
  const intents = new SignalwireIntentsService(db, config, devices, identity, audit, status);
  return { prisma, redis, config, db, realtime, audit, identity, status, devices, calls, intents };
}

export type SignalwireTestServices = ReturnType<typeof buildSignalwireServices>;

/** A user with the grant, a device, a fresh credential, and a usable caller ID. */
export async function seedSignalwireUser(s: SignalwireTestServices, role = 'OPERATOR') {
  const userId = randomUUID();
  s.prisma
    .table('user')
    .push({ id: userId, email: `${role.toLowerCase()}@example.test`, role, disabledAt: null });
  if (role !== 'OWNER')
    s.prisma
      .table('signalwireAccess')
      .push({ userId, enabled: true, createdAt: new Date(), updatedAt: new Date() });
  const principal = { id: userId, email: `${role.toLowerCase()}@example.test`, role };
  const deviceId = randomUUID();
  await s.devices.enroll(principal, { id: deviceId, name: 'Test browser' });
  const credential = await s.devices.issueCredential(principal, deviceId);
  const callerId = await (s.db as any).signalwireCallerId.create({
    data: {
      e164: '+12025550147',
      userId,
      kind: 'VERIFIED',
      gatewayName: 'sw_verified_main',
      verifiedAt: new Date(),
      providerResourceId: randomUUID(),
    },
  });
  return { userId, principal, deviceId, credential, callerId };
}
