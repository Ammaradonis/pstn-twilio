/**
 * Hard-bounce suppression for outreach email.
 *
 * Gmail drops a delivery-failure notice (a DSN) into the sender's inbox when an
 * address doesn't exist. Before this, nothing read them, so a dead address
 * stayed in a school's recipients for all 6 emails of every sequence. This
 * service reads those notices from the connected Gmail account every half hour
 * (the gmail.readonly grant the reply check already uses) and records each
 * permanently failed address in email_suppressions. Then:
 *   - GmailService leaves suppressed addresses out of every message, and a
 *     sequence whose every address bounced stops as BOUNCED;
 *   - the email finder never writes a suppressed address back into a sheet.
 *
 * Only permanent failures count: "Action: failed" with a 5.x.x status, except a
 * full mailbox (5.2.2), which is usually temporary. Delay notices are ignored.
 */

import { Injectable, Logger, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common';
import type { SheetsPortal } from '@pstn-twilio/shared';

import { backgroundJobsOff } from '../common/background-jobs';
import { PrismaService } from '../prisma/prisma.service';
import { RedisService } from '../redis/redis.service';

import { GMAIL_READ_SCOPE, portalOf, SheetsService } from './sheets.service';
import { extractEmails } from './sheets.util';

const SCAN_MS = 30 * 60_000;
const FIRST_SCAN_MS = 60_000;
// The first scan looks this far back: every multi-address send so far.
const FIRST_LOOKBACK_MS = 45 * 24 * 60 * 60_000;
// Each scan re-reads the last hour before the previous one, so a notice that
// arrived while a scan was running is never skipped. Upserts make that free.
const OVERLAP_S = 3600;
const PAGE_SIZE = 100;
const MAX_PAGES = 5;
const CACHE_MS = 5 * 60_000;
// One cursor per Google account: the two mailboxes have their own notices.
const cursorKey = (userId: string, portal: string) => `email-bounces:cursor:${userId}:${portal}`;

export interface BouncedRecipient {
  address: string;
  /** Enhanced status code (5.1.1), when the notice gives one. */
  statusCode: string | null;
  reason: string | null;
}

/**
 * The permanently failed recipients in one delivery-status notice, given the
 * whole message as text. Empty for a delay notice, a temporary failure, a full
 * mailbox, or anything that isn't a bounce.
 */
export function parseBounce(message: string): BouncedRecipient[] {
  const text = message.replace(/=\r?\n/g, ''); // quoted-printable soft breaks
  const split = text.search(/\r?\n\r?\n/);
  const headerText = (split === -1 ? text : text.slice(0, split)).replace(/\r?\n[ \t]+/g, ' ');
  const header = (name: string) =>
    new RegExp(`^${name}:\\s*(.*)$`, 'im').exec(headerText)?.[1]?.trim() ?? '';
  const subject = header('Subject');
  if (/\bdela(y|yed)\b|\bwarning\b|\bstill trying\b/i.test(subject)) return [];

  const out = new Map<string, BouncedRecipient>();
  const add = (address: string, statusCode: string | null, reason: string | null) => {
    const clean = extractEmails(address)[0]?.toLowerCase();
    if (!clean || !isPermanent(statusCode)) return;
    if (!out.has(clean)) out.set(clean, { address: clean, statusCode, reason });
  };

  // message/delivery-status: one block per recipient (RFC 3464).
  for (const block of text.split(/\r?\n\s*\r?\n/)) {
    const recipient = /^Final-Recipient:\s*rfc822;\s*<?([^\s>]+)>?/im.exec(block)?.[1];
    if (!recipient) continue;
    const action = /^Action:\s*(\S+)/im.exec(block)?.[1]?.toLowerCase() ?? '';
    const status = /^Status:\s*(\d\.\d{1,3}\.\d{1,3})/im.exec(block)?.[1] ?? null;
    if (action && action !== 'failed') continue;
    if (!action && !status?.startsWith('5')) continue;
    const diagnostic = /^Diagnostic-Code:\s*(?:smtp;\s*)?(.+)$/im.exec(block)?.[1]?.trim() ?? null;
    add(recipient, status ?? '5.0.0', diagnostic?.slice(0, 300) ?? null);
  }
  if (out.size) return [...out.values()];

  // No machine-readable part: Gmail's and Exim's X-Failed-Recipients header,
  // which they only set for a permanent failure.
  const failed = header('X-Failed-Recipients');
  if (!failed) return [];
  const status = /\b(5\.\d{1,3}\.\d{1,3})\b/.exec(text)?.[1] ?? '5.0.0';
  const reason =
    /^.*\b(?:550|551|552|553|554)\b.*$/m
      .exec(text.slice(split === -1 ? 0 : split))?.[0]
      ?.trim()
      .slice(0, 300) ?? null;
  for (const address of extractEmails(failed)) add(address, status, reason);
  return [...out.values()];
}

/** A permanent failure worth suppressing: 5.x.x, except a full mailbox. */
function isPermanent(statusCode: string | null): boolean {
  if (!statusCode) return true;
  return statusCode.startsWith('5') && statusCode !== '5.2.2';
}

@Injectable()
export class EmailSuppressionService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(EmailSuppressionService.name);
  private readonly cache = new Map<string, { at: number; addresses: Set<string> }>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private firstTimer: ReturnType<typeof setTimeout> | null = null;
  private scanning = false;
  private readonly noScopeLogged = new Set<string>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly sheets: SheetsService,
    @Optional() private readonly redis?: RedisService,
  ) {}

  onModuleInit(): void {
    if (backgroundJobsOff('Bounce scan')) return;
    this.firstTimer = setTimeout(() => void this.scan(), FIRST_SCAN_MS);
    this.firstTimer.unref?.();
    this.timer = setInterval(() => void this.scan(), SCAN_MS);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    if (this.firstTimer) clearTimeout(this.firstTimer);
  }

  /** Lowercase addresses this user's outreach must not send to. */
  async suppressed(userId: string): Promise<Set<string>> {
    const hit = this.cache.get(userId);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.addresses;
    const rows = await this.prisma.emailSuppression.findMany({
      where: { userId },
      select: { address: true },
    });
    const addresses = new Set(rows.map((r) => r.address.toLowerCase()));
    this.cache.set(userId, { at: Date.now(), addresses });
    return addresses;
  }

  /** The newest bounces, for the Settings page. */
  async list(userId: string, take = 50) {
    const [total, rows] = await Promise.all([
      this.prisma.emailSuppression.count({ where: { userId } }),
      this.prisma.emailSuppression.findMany({
        where: { userId },
        orderBy: { bouncedAt: 'desc' },
        take,
        select: { address: true, reason: true, statusCode: true, bouncedAt: true },
      }),
    ]);
    return {
      total,
      recent: rows.map((r) => ({ ...r, bouncedAt: r.bouncedAt.toISOString() })),
    };
  }

  /** Allow an address again (it was fixed, or the bounce was a mistake). */
  async remove(userId: string, address: string): Promise<boolean> {
    const { count } = await this.prisma.emailSuppression.deleteMany({
      where: { userId, address: address.trim().toLowerCase() },
    });
    this.cache.delete(userId);
    return count > 0;
  }

  /** Read new delivery-failure notices for every connection that can read mail. */
  async scan(now = new Date()): Promise<void> {
    if (this.scanning) return;
    this.scanning = true;
    try {
      const connections = await this.prisma.googleSheetsConnection.findMany({
        select: { userId: true, portal: true, scopes: true },
      });
      for (const { userId, portal, scopes } of connections) {
        if (!scopes.split(/\s+/).includes(GMAIL_READ_SCOPE)) {
          if (!this.noScopeLogged.has(`${userId}|${portal}`)) {
            this.noScopeLogged.add(`${userId}|${portal}`);
            this.logger.warn(
              `Bounce check off for ${portal}: that Google connection has no gmail.readonly grant. Reconnect it in Settings → Google Sheets & Gmail.`,
            );
          }
          continue;
        }
        try {
          await this.scanUser(userId, portalOf(portal), now);
        } catch (err) {
          this.logger.warn(`Bounce check for ${portal} failed: ${(err as Error).message}`);
        }
      }
    } catch (err) {
      this.logger.warn(`Bounce check unavailable: ${(err as Error).message}`);
    } finally {
      this.scanning = false;
    }
  }

  private async scanUser(userId: string, portal: SheetsPortal, now: Date): Promise<void> {
    const stored = Number(
      await this.redis?.client.get(cursorKey(userId, portal)).catch(() => null),
    );
    const since =
      Number.isFinite(stored) && stored > 0
        ? stored - OVERLAP_S
        : Math.floor((now.getTime() - FIRST_LOOKBACK_MS) / 1000);
    const token = await this.sheets.getAccessToken(userId, portal);
    const q = `from:(mailer-daemon OR postmaster) after:${since}`;
    let pageToken: string | undefined;
    let read = 0;
    let added = 0;
    for (let page = 0; page < MAX_PAGES; page++) {
      const url = new URL('https://gmail.googleapis.com/gmail/v1/users/me/messages');
      url.searchParams.set('q', q);
      url.searchParams.set('maxResults', String(PAGE_SIZE));
      if (pageToken) url.searchParams.set('pageToken', pageToken);
      const list = await gmailJson<{ messages?: { id: string }[]; nextPageToken?: string }>(
        token,
        url.toString(),
      );
      for (const { id } of list.messages ?? []) {
        const msg = await gmailJson<{ raw?: string; internalDate?: string }>(
          token,
          `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(id)}?format=raw`,
        );
        read++;
        if (!msg.raw) continue;
        const bouncedAt = msg.internalDate ? new Date(Number(msg.internalDate)) : now;
        for (const b of parseBounce(Buffer.from(msg.raw, 'base64url').toString('utf8'))) {
          const result = await this.prisma.emailSuppression.upsert({
            where: { userId_address: { userId, address: b.address } },
            create: {
              userId,
              address: b.address,
              reason: b.reason,
              statusCode: b.statusCode,
              gmailMessageId: id,
              bouncedAt,
            },
            update: {},
            select: { gmailMessageId: true },
          });
          if (result.gmailMessageId === id) added++;
        }
      }
      pageToken = list.nextPageToken;
      if (!pageToken) break;
    }
    await this.redis?.client
      .set(cursorKey(userId, portal), String(Math.floor(now.getTime() / 1000)))
      .catch(() => undefined);
    if (added) {
      this.cache.delete(userId);
      this.logger.log(`Bounce check: ${read} notice(s) read; ${added} address(es) now suppressed.`);
    }
  }
}

async function gmailJson<T>(token: string, url: string): Promise<T> {
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  const json = (await res.json().catch(() => ({}))) as T & { error?: { message?: string } };
  if (!res.ok) throw new Error(`Gmail read failed: ${json.error?.message ?? `HTTP ${res.status}`}`);
  return json;
}
