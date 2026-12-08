import {
  Inject,
  Injectable,
  Logger,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';

import { PrismaService } from '../prisma/prisma.service';
import { RedisService } from '../redis/redis.service';

import { SignalwireCallsService } from './signalwire-calls.service';
import { SignalwireStatusService } from './signalwire-status.service';
import { SignalwireConfig } from './signalwire.config';

const LIVE = [
  'CREATED',
  'AUTHORIZED',
  'INITIATED',
  'RINGING',
  'EARLY_MEDIA',
  'IN_PROGRESS',
  'ON_HOLD',
] as const;
const TICK_MS = 30_000;
const PRUNE_EVERY_MS = 60 * 60_000;
/** An unanswered call that has not ended this long after it was authorized is a ghost. */
const UNANSWERED_GHOST_MS = 5 * 60_000;
/** How long after the end a CDR may still arrive before the call is flagged. */
const CDR_GRACE_MS = 10 * 60_000;

/**
 * Background safety net, running only when the platform is enabled.
 *
 *  - Ghost calls: a call still "live" past its ceiling gets a hangup command and a
 *    WATCHDOG terminal status. WATCHDOG ranks below CDR, so a CDR that arrives later
 *    still corrects the status and timings.
 *  - Missing CDRs: an ended call with no A-leg CDR after the grace period is marked
 *    `CDR_MISSING` for reconciliation, never silently treated as fine.
 *  - Expired switch commands and old intents/credentials are pruned.
 *
 * A Redis lock keeps two machines from doing the same sweep; every step is idempotent,
 * so if Redis is down the sweep still runs.
 */
@Injectable()
export class SignalwireMaintenanceService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(SignalwireMaintenanceService.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private lastPrune = 0;

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(RedisService) private readonly redis: RedisService,
    @Inject(SignalwireConfig) private readonly config: SignalwireConfig,
    @Inject(SignalwireCallsService) private readonly calls: SignalwireCallsService,
    @Inject(SignalwireStatusService) private readonly status: SignalwireStatusService,
  ) {}

  onModuleInit(): void {
    if (!this.config.env.enabled || process.env.NODE_ENV === 'test') return;
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async tick(now = new Date()): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      if (!(await this.lock())) return;
      await this.sweepGhostCalls(now);
      await this.flagMissingCdrs(now);
      if (now.getTime() - this.lastPrune > PRUNE_EVERY_MS) {
        await this.prune(now);
        this.lastPrune = now.getTime();
      }
      await this.status.mark('maintenance', 'pass', 'Watchdog sweep completed.');
    } catch (error) {
      this.logger.warn(
        `Maintenance sweep failed: ${error instanceof Error ? error.message : 'unknown'}`,
      );
      await this.status.mark('maintenance', 'fail', 'Watchdog sweep failed; see API logs.');
    } finally {
      this.running = false;
    }
  }

  private async lock(): Promise<boolean> {
    try {
      const won = await this.redis.client.set(
        'signalwire:maintenance:lock',
        '1',
        'PX',
        TICK_MS - 2_000,
        'NX',
      );
      return won === 'OK';
    } catch {
      return true;
    }
  }

  async sweepGhostCalls(now: Date): Promise<number> {
    const ceilingMs = (this.config.env.maxCallSeconds + 120) * 1000;
    const candidates = await this.prisma.signalwireCall.findMany({
      where: {
        status: { in: [...LIVE] },
        OR: [
          { answeredAt: null, createdAt: { lt: new Date(now.getTime() - UNANSWERED_GHOST_MS) } },
          { answeredAt: { lt: new Date(now.getTime() - ceilingMs) } },
        ],
      },
      take: 50,
    });
    for (const call of candidates) {
      await this.calls.enqueueHangup(call.fsCallUuid, 'watchdog');
      const next = call.answeredAt ? 'COMPLETED' : 'FAILED';
      await this.calls.transition(
        call.id,
        next,
        'WATCHDOG',
        { hangupCause: call.hangupCause ?? 'WATCHDOG_TIMEOUT' },
        now,
      );
      this.logger.warn(`Watchdog ended a call that was still ${call.status} past its limit.`);
    }
    return candidates.length;
  }

  async flagMissingCdrs(now: Date): Promise<number> {
    const stale = await this.prisma.signalwireCall.findMany({
      where: {
        endedAt: { lt: new Date(now.getTime() - CDR_GRACE_MS) },
        reconciliationStatus: 'PENDING',
        events: { none: { eventType: 'cdr.a' } },
      },
      select: { id: true },
      take: 100,
    });
    if (stale.length > 0) {
      await this.prisma.signalwireCall.updateMany({
        where: { id: { in: stale.map((c) => c.id) }, reconciliationStatus: 'PENDING' },
        data: { reconciliationStatus: 'CDR_MISSING' },
      });
      await this.status.mark(
        'cdr',
        'warn',
        `${stale.length} ended call(s) have no switch CDR after ${CDR_GRACE_MS / 60_000} min.`,
      );
    }
    return stale.length;
  }

  async prune(now: Date): Promise<void> {
    const day = 86_400_000;
    await this.prisma.signalwireFsCommand.updateMany({
      where: { status: { in: ['PENDING', 'CLAIMED'] }, expiresAt: { lte: now } },
      data: { status: 'EXPIRED' },
    });
    await this.prisma.signalwireFsCommand.deleteMany({
      where: { createdAt: { lt: new Date(now.getTime() - 7 * day) } },
    });
    await this.prisma.signalwireCallIntent.deleteMany({
      where: { consumedAt: null, expiresAt: { lt: new Date(now.getTime() - 7 * day) } },
    });
    await this.prisma.signalwireSipCredential.deleteMany({
      where: { expiresAt: { lt: new Date(now.getTime() - 30 * day) } },
    });
  }
}
