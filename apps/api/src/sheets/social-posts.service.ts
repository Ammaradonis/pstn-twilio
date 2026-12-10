/**
 * The queue of school profiles whose newest post the Galaxy A20e should read,
 * and the answer for each email: the post, wait for the phone, or nothing.
 * See social-post.ts for what goes into the email.
 */

import { Injectable, Logger } from '@nestjs/common';
import type { Prisma } from '@prisma/client';

import { PrismaService } from '../prisma/prisma.service';

import type { RowData } from './follow-up-vars';
import {
  cleanSocialPost,
  POST_HOLD_MS,
  socialLookupFor,
  type PostState,
  type SocialLookup,
} from './social-post';

/** A found post is read again after this long, so later sequences tell a fresh one. */
export const POST_REFRESH_MS = 30 * 24 * 60 * 60 * 1000;
/** A profile with no usable post is tried again after this long. */
export const NONE_RECHECK_MS = 14 * 24 * 60 * 60 * 1000;
/** How long the phone has to report on a claimed profile before it is handed out again. */
export const CLAIM_LEASE_MS = 20 * 60 * 1000;
const MAX_ATTEMPTS = 6;
const ENQUEUE_EVERY_MS = 10 * 60 * 1000;

export interface SocialPostClaim {
  id: string;
  lookupKey: string;
  platform: string;
  schoolTitle: string | null;
  website: string | null;
}

export type SocialPostResult =
  | { id: string; outcome: 'found'; post: unknown }
  | { id: string; outcome: 'none'; reason: string }
  | { id: string; outcome: 'retry'; reason: string; retryAfterS?: number };

@Injectable()
export class SocialPostsService {
  private readonly logger = new Logger(SocialPostsService.name);
  private lastEnqueue = 0;

  constructor(private readonly prisma: PrismaService) {}

  /**
   * What the next email for this lead can say. A lead seen for the first time
   * joins the phone's queue, and its emails wait up to a day for the answer.
   */
  async stateFor(
    row: RowData,
    schoolTitle: string | null,
    needBy: Date | null,
    now: Date,
  ): Promise<PostState> {
    const lookup = socialLookupFor(row);
    if (!lookup) return { kind: 'none' };
    let stored = await this.prisma.socialPost.findUnique({ where: { lookupKey: lookup.key } });
    if (!stored) {
      await this.queue([{ lookup, schoolTitle, needBy: needBy ?? now }]);
      stored = await this.prisma.socialPost.findUnique({ where: { lookupKey: lookup.key } });
      if (!stored) return { kind: 'none' };
    }
    const checked = stored.checkedAt?.getTime() ?? 0;
    if (stored.status === 'FOUND') {
      const post = cleanSocialPost(stored.post, now);
      if (now.getTime() - checked > POST_REFRESH_MS) await this.requeue(stored.id, now);
      return post ? { kind: 'found', post } : { kind: 'none' };
    }
    if (stored.status === 'NONE') {
      if (now.getTime() - checked <= NONE_RECHECK_MS) return { kind: 'none' };
      await this.requeue(stored.id, now);
      return { kind: 'waiting', until: new Date(now.getTime() + POST_HOLD_MS) };
    }
    const until = new Date(stored.queuedAt.getTime() + POST_HOLD_MS);
    return until > now ? { kind: 'waiting', until } : { kind: 'none' };
  }

  private async requeue(id: string, now: Date): Promise<void> {
    await this.prisma.socialPost.updateMany({
      where: { id, status: { not: 'PENDING' } },
      data: { status: 'PENDING', queuedAt: now, needBy: now, attempts: 0, leaseUntil: null },
    });
  }

  private async queue(
    items: { lookup: SocialLookup; schoolTitle: string | null; needBy: Date }[],
  ): Promise<number> {
    if (!items.length) return 0;
    const created = await this.prisma.socialPost.createMany({
      data: items.map(({ lookup, schoolTitle, needBy }) => ({
        lookupKey: lookup.key,
        platform: lookup.platform,
        schoolTitle: schoolTitle?.slice(0, 200) ?? null,
        website: lookup.website ?? null,
        needBy,
      })),
      skipDuplicates: true,
    });
    return created.count;
  }

  /**
   * Every lead with emails still to send and no post told yet joins the
   * queue, so the post is usually known before its email is due.
   */
  async enqueueActive(now: Date): Promise<number> {
    const [pushes, metas] = await Promise.all([
      this.prisma.sheetsPushLog.findMany({
        where: {
          emailStatus: { in: ['PENDING', 'SENDING', 'WAITING_RESEARCH'] },
          socialPostStep: null,
        },
        select: { rowData: true, schoolName: true, emailDueAt: true },
        orderBy: { emailDueAt: 'asc' },
        take: 3000,
      }),
      this.prisma.metaAdOutreach.findMany({
        where: { status: { in: ['PENDING', 'SENDING', 'WAITING_EMAIL'] }, socialPostStep: null },
        select: { rowData: true, schoolTitle: true, dueAt: true },
        orderBy: { dueAt: 'asc' },
        take: 3000,
      }),
    ]);
    const wanted = new Map<
      string,
      { lookup: SocialLookup; schoolTitle: string | null; needBy: Date }
    >();
    const add = (row: unknown, schoolTitle: string | null, due: Date | null) => {
      const lookup = socialLookupFor((row ?? {}) as RowData);
      if (!lookup) return;
      const needBy = due ?? now;
      const have = wanted.get(lookup.key);
      if (!have || needBy < have.needBy) wanted.set(lookup.key, { lookup, schoolTitle, needBy });
    };
    for (const p of pushes) add(p.rowData, p.schoolName, p.emailDueAt);
    for (const m of metas) add(m.rowData, m.schoolTitle, m.dueAt);
    if (!wanted.size) return 0;
    const known = new Set(
      (
        await this.prisma.socialPost.findMany({
          where: { lookupKey: { in: [...wanted.keys()] } },
          select: { lookupKey: true },
        })
      ).map((r) => r.lookupKey),
    );
    const added = await this.queue([...wanted.values()].filter((w) => !known.has(w.lookup.key)));
    if (added) this.logger.log(`Queued ${added} school profile(s) for their newest post`);
    return added;
  }

  /** The next profiles for the phone, the soonest-needed first. */
  async claim(max: number, now = new Date()): Promise<SocialPostClaim[]> {
    if (now.getTime() - this.lastEnqueue > ENQUEUE_EVERY_MS) {
      this.lastEnqueue = now.getTime();
      await this.enqueueActive(now).catch((err: unknown) => {
        this.logger.warn(`Queueing profiles for posts failed: ${(err as Error).message}`);
      });
    }
    const free: Prisma.SocialPostWhereInput = {
      status: 'PENDING',
      OR: [{ leaseUntil: null }, { leaseUntil: { lt: now } }],
    };
    const rows = await this.prisma.socialPost.findMany({
      where: free,
      orderBy: [{ needBy: { sort: 'asc', nulls: 'last' } }, { queuedAt: 'asc' }],
      take: Math.max(1, Math.min(max, 10)),
      select: { id: true, lookupKey: true, platform: true, schoolTitle: true, website: true },
    });
    const claimed: SocialPostClaim[] = [];
    for (const row of rows) {
      const taken = await this.prisma.socialPost.updateMany({
        where: { id: row.id, ...free },
        data: { leaseUntil: new Date(now.getTime() + CLAIM_LEASE_MS), attempts: { increment: 1 } },
      });
      if (taken.count) claimed.push(row);
    }
    return claimed;
  }

  async results(results: SocialPostResult[], now = new Date()): Promise<{ saved: number }> {
    let saved = 0;
    for (const result of results) {
      const row = await this.prisma.socialPost.findUnique({ where: { id: result.id } });
      if (!row) continue;
      if (result.outcome === 'found') {
        const post = cleanSocialPost(result.post, now);
        await this.prisma.socialPost.update({
          where: { id: row.id },
          data: post
            ? {
                status: 'FOUND',
                post: post as unknown as Prisma.InputJsonValue,
                reason: null,
                checkedAt: now,
                leaseUntil: null,
              }
            : {
                status: 'NONE',
                reason: 'The post the phone read failed the checks.',
                checkedAt: now,
                leaseUntil: null,
              },
        });
        if (post) {
          this.logger.log(
            `Post for ${row.lookupKey}: ${post.platform} ${post.kind} of ${post.postedOn}`,
          );
        }
      } else if (result.outcome === 'none' || row.attempts >= MAX_ATTEMPTS) {
        await this.prisma.socialPost.update({
          where: { id: row.id },
          data: {
            status: 'NONE',
            reason: result.reason.slice(0, 300),
            checkedAt: now,
            leaseUntil: null,
          },
        });
      } else {
        const wait = Math.min(Math.max(result.retryAfterS ?? 1800, 60), 86_400) * 1000;
        await this.prisma.socialPost.update({
          where: { id: row.id },
          data: { reason: result.reason.slice(0, 300), leaseUntil: new Date(now.getTime() + wait) },
        });
      }
      saved++;
    }
    return { saved };
  }

  /** Counts for the owner: how far the phone has got. */
  async summary(): Promise<Record<string, number>> {
    const groups = await this.prisma.socialPost.groupBy({ by: ['status'], _count: { _all: true } });
    return Object.fromEntries(groups.map((g) => [g.status, g._count._all]));
  }
}
