/**
 * Email finder queue.
 *
 * Picking a tab on the Dial page queues every row that has no email yet.
 * The worker on the user's PC (workers/email-finder) claims rows, researches
 * them and posts results back; results are written into the tab in batches:
 * email, emailType, emailSource, decisionMaker and contactForm columns
 * (created next to the data if missing). Rows are matched by a fingerprint of
 * name + phone + website, so sorting or inserting rows mid-run is safe, and a
 * row that already has an email is never overwritten. Each address found is
 * also pushed to the user's open Dial page (and listed by status() for polling).
 *
 * Deepen (mode DEEPEN, a switch on the Dial page) is the address hunt for the
 * rows the normal pass skips: rows that already have an address. It re-researches
 * them with the collect-every-address engine and adds what it finds after the
 * addresses already in the cell. Rows the collect-every-address engine itself
 * researched (since COLLECT_ALL_SINCE) are skipped: they already got everything
 * the free sources had. Deepen rows wait behind every other queued row, so a
 * school with no address at all is always researched first.
 *
 * Phone Hunter (mode PHONE, a switch on the Dial page) is the same idea for
 * numbers. The sheet's phoneNumber column holds the number Google's Business
 * Profile carries; morePhoneNumbers is where the school's other numbers go (the
 * front desk, the owner's mobile, a second branch), at most 10 per cell and
 * comma-separated like the email column. Its rows wait behind the address hunt
 * and ahead of Deepen: a school nobody can call yet comes before one that only
 * lacks another address.
 */

import { createHash, randomUUID } from 'crypto';

import {
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import {
  MORE_PHONE_NUMBERS_LIMIT,
  type DialingCountry,
  type EmailFinderFindDto,
  type EmailFinderJobStatus,
  type EmailFinderStatusDto,
} from '@pstn-twilio/shared';

import { backgroundJobsOff } from '../common/background-jobs';
import { PrismaService } from '../prisma/prisma.service';
import { RealtimeService } from '../realtime/realtime.service';
import { RedisService } from '../redis/redis.service';

import { EmailSuppressionService } from './email-suppression.service';
import { cleanProfile } from './school-profile';
import {
  FINDER_HEADERS,
  MORE_PHONES_HEADER,
  SheetsService,
  SheetsUnavailableError,
  findColumns,
  firstEmptyColumn,
  isNoAccessError,
  rowAddress,
  text,
  type Columns,
  type Row,
} from './sheets.service';
import {
  a1,
  appendAddresses,
  appendPhones,
  cleanPhoneE164,
  columnLetter,
  extractEmail,
  extractEmails,
  extractPhones,
  fitAddressList,
  joinPhones,
  joinRecipients,
  limitPhones,
  nationalDigits,
  normalizeHeader,
  phoneCountry,
  phoneE164,
  withoutAddresses,
} from './sheets.util';

const WORKER_SEEN_KEY = 'email-finder:worker:last-seen';
const WORKER_ONLINE_MS = 2 * 60_000;
const CLAIM_TIMEOUT_MS = 20 * 60_000;
const MAX_ATTEMPTS = 3;
const FLUSH_DELAY_MS = 15_000;
const FINAL = ['FOUND', 'CONTACT_FORM', 'NOT_FOUND', 'FAILED'];
const RECENT_FINDS = 5;
/**
 * When the worker started collecting every address a school publishes (commit
 * f74e11d, live on the PC the morning of 2026-11-26). An address-hunt row it
 * finished since then already holds everything the free sources had.
 */
export const COLLECT_ALL_SINCE = new Date('2026-11-26T05:06:11Z');

export interface FinderRowInput {
  title: string;
  website: string;
  address: string;
  phone: string;
  category: string;
  facebook: string;
  instagram: string;
  sharedDomainCount: number;
  /** Deepen rows: the addresses the cell already had when the row was queued. */
  knownEmails?: string[];
  /** Phone Hunter rows: the numbers the row already has, in E.164. */
  knownPhones?: string[];
  /** Phone Hunter rows: the country the row's own number belongs to. */
  country?: DialingCountry;
}

export interface FinderResult {
  id: string;
  status: 'FOUND' | 'CONTACT_FORM' | 'NOT_FOUND' | 'FAILED' | 'RETRY';
  leaseToken: string;
  retryAfter?: number;
  researchComplete?: boolean;
  email?: string | null;
  emailType?: string | null;
  confidence?: number | null;
  sourceUrl?: string | null;
  decisionMaker?: string | null;
  contactFormUrl?: string | null;
  notes?: string | null;
  method?: string | null;
  enrichment?: Record<string, string> | null;
  /** Profile mode only: what the school publishes about itself (see school-profile.ts). */
  profile?: unknown;
  /** Phone Hunter only: the numbers found beyond the row's own, best first. */
  phones?: string[] | null;
}

/** Details the finder verified for a row's empty cells, by sheet column. */
const ENRICHMENT_COLUMNS = [
  ['websiteUrl', 'website'],
  ['phoneNumber', 'phone'],
  ['facebookUrl', 'facebook'],
  ['instagramUrl', 'instagram'],
  ['youtubeUrl', 'youtube'],
  ['twitterUrl', 'twitter'],
  ['linkedinUrl', 'linkedin'],
  ['tiktokUrl', 'tiktok'],
] as const;

/**
 * EMAIL hunts addresses; ENRICH hunts the social profile URLs and fills those
 * columns; PROFILE reads what the school publishes about itself (programmes,
 * instructors, the timetable) so the Status cell can be personalised. DEEPEN
 * hunts more addresses for rows that already have one; PHONE hunts more numbers
 * for every row and writes them into the morePhoneNumbers column. They are
 * separate jobs so a tab can run them independently, and so one never waits
 * behind another's queue (except DEEPEN, which yields to all of them).
 */
export type FinderMode = 'EMAIL' | 'ENRICH' | 'PROFILE' | 'DEEPEN' | 'PHONE';

/** The sheet columns enrichment mode owns: it overwrites these by design. */
const SOCIAL_COLUMNS = new Set([
  'facebookUrl',
  'instagramUrl',
  'youtubeUrl',
  'twitterUrl',
  'linkedinUrl',
  'tiktokUrl',
]);

/**
 * Enrichment key -> the header key `findColumns` reports for it. The two differ
 * (`facebookUrl` is the API/DTO name, `facebook` is the sheet column), and using
 * the wrong one silently reads `undefined` and reports every row incomplete.
 */
const SOCIAL_COLUMN_KEYS: readonly [string, keyof Columns][] = [
  ['facebookUrl', 'facebook'],
  ['instagramUrl', 'instagram'],
  ['youtubeUrl', 'youtube'],
  ['twitterUrl', 'twitter'],
  ['linkedinUrl', 'linkedin'],
  ['tiktokUrl', 'tiktok'],
];

/**
 * Whether every social column the sheet has is already filled, so enrichment
 * would have nothing to add. Columns the sheet does not have are not counted:
 * a sheet with only facebook/instagram is "full" once both are set.
 */
export function socialColumnsFull(row: readonly unknown[], cols: Columns): boolean {
  let present = 0;
  for (const [, key] of SOCIAL_COLUMN_KEYS) {
    const index = cols[key];
    if (typeof index !== 'number' || index === -1) continue;
    present++;
    if (!String(row[index] ?? '').trim()) return false;
  }
  // No social columns at all: never "full", or the button would do nothing.
  return present > 0;
}

/** Known columns only; links must be http(s), phone numbers phone-shaped. */
export function cleanEnrichment(input: unknown): Record<string, string> | null {
  if (!input || typeof input !== 'object') return null;
  const out: Record<string, string> = {};
  for (const [key] of ENRICHMENT_COLUMNS) {
    const value = (input as Record<string, unknown>)[key];
    if (typeof value !== 'string') continue;
    const v = value.trim();
    if (key === 'phoneNumber' ? /^\+?[\d\s().-]{7,40}$/.test(v) : /^https?:\/\/\S+$/i.test(v)) {
      out[key] = v.slice(0, 1000);
    }
  }
  return Object.keys(out).length ? out : null;
}

@Injectable()
export class EmailFinderService implements OnModuleDestroy, OnModuleInit {
  private readonly logger = new Logger(EmailFinderService.name);
  private readonly flushTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly flushing = new Map<string, Promise<void>>();

  private recoveryTimer: ReturnType<typeof setInterval> | null = null;
  private readonly starts = new Map<string, Promise<EmailFinderStatusDto>>();

  onModuleInit(): void {
    if (backgroundJobsOff('Email-finder recovery')) return;
    void this.recover();
    this.recoveryTimer = setInterval(() => void this.recover(), 60_000);
    this.recoveryTimer.unref?.();
  }

  private async recover(): Promise<void> {
    try {
      const pending = await this.prisma.emailFinderRow.findMany({
        where: { writtenAt: null, status: { in: FINAL }, job: { status: { not: 'CANCELLED' } } },
        distinct: ['jobId'],
        select: { jobId: true },
        take: 100,
      });
      for (const row of pending) this.scheduleFlush(row.jobId, 100);
    } catch {
      this.logger.warn('Email finder recovery unavailable; retrying in one minute.');
    }
  }

  constructor(
    private readonly prisma: PrismaService,
    private readonly sheets: SheetsService,
    private readonly redis: RedisService,
    private readonly realtime: RealtimeService,
    @Optional() private readonly suppressions?: EmailSuppressionService,
  ) {}

  onModuleDestroy(): void {
    if (this.recoveryTimer) clearInterval(this.recoveryTimer);
    for (const t of this.flushTimers.values()) clearTimeout(t);
  }

  // ── Dial page ─────────────────────────────────────────────────────────────

  /** Queue a tab's rows that have no email yet; safe to call on every selection. */
  start(
    userId: string,
    spreadsheetId: string,
    sheetTitle: string,
    mode: FinderMode = 'EMAIL',
  ): Promise<EmailFinderStatusDto> {
    const key = JSON.stringify([userId, spreadsheetId, sheetTitle, mode]);
    const existing = this.starts.get(key);
    if (existing) return existing;
    const run = this.startTab(userId, spreadsheetId, sheetTitle, mode).finally(() =>
      this.starts.delete(key),
    );
    this.starts.set(key, run);
    return run;
  }

  private async startTab(
    userId: string,
    spreadsheetId: string,
    sheetTitle: string,
    mode: FinderMode,
  ): Promise<EmailFinderStatusDto> {
    // The account that can actually open this sheet, which is also the one every
    // write-back will use. A sheet neither account can open stops here with the
    // "cannot access the selected spreadsheet" message instead of queueing work
    // that could never be written.
    const rows = await this.sheets
      .openSpreadsheet(userId, spreadsheetId, (token) =>
        this.sheets.fetchRows(token, spreadsheetId, sheetTitle),
      )
      .then((open) => open.result);
    const cols = findColumns((rows[0] ?? []).map(normalizeHeader));
    if (cols.school === -1) {
      throw new SheetsUnavailableError(
        `"${sheetTitle}" needs a title (school name) column in row 1 for the email finder.`,
      );
    }

    const domainCounts = new Map<string, number>();
    for (const row of rows.slice(1)) {
      const host = hostOf(text(row[cols.website]));
      if (host) domainCounts.set(host, (domainCounts.get(host) ?? 0) + 1);
    }

    const queued: { fingerprint: string; input: FinderRowInput; rowIndex: number }[] = [];
    let alreadyHadEmail = 0;
    let alreadyComplete = 0;
    // Deepen: rows the collect-every-address engine already researched.
    const deepAlready =
      mode === 'DEEPEN' ? await this.deepFingerprints(userId, spreadsheetId, sheetTitle) : null;
    let alreadyDeep = 0;
    let noAddress = 0;
    // Phone Hunter: rows whose cell is full, and rows with nothing to search by.
    let phonesFull = 0;
    let nothingToSearch = 0;
    const seen = new Set<string>();
    const rowIndexByFingerprint = new Map<string, number>();
    const dataRows = rows.slice(1);
    for (let i = 0; i < dataRows.length; i++) {
      const row = dataRows[i]!;
      const title = text(row[cols.school]).trim();
      if (!title) continue;
      // Every data row's sheet position, for the rows already queued before this
      // column existed (see the backfill below).
      rowIndexByFingerprint.set(fingerprint(row, cols), i + 2);
      // The address hunt skips rows that already have an address. Enrichment
      // must not: an address says nothing about whether the social columns are
      // filled, and those are exactly what it was asked for.
      if (mode === 'EMAIL' && cols.email !== -1 && extractEmail(text(row[cols.email]))) {
        alreadyHadEmail++;
        continue;
      }
      // Deepen is the opposite: only rows that already have an address, and
      // not the ones the collect-every-address engine has already been through.
      const known =
        mode === 'DEEPEN' && cols.email !== -1 ? extractEmails(text(row[cols.email])) : [];
      if (mode === 'DEEPEN') {
        if (known.length === 0) {
          noAddress++;
          continue;
        }
        if (deepAlready!.has(fingerprint(row, cols))) {
          alreadyDeep++;
          continue;
        }
      }
      // Enrichment skips a row only when every social column it owns is already
      // filled, which is the one case where it has nothing to add.
      if (mode === 'ENRICH' && socialColumnsFull(row, cols)) {
        alreadyComplete++;
        continue;
      }
      // Profile mode needs somewhere to read: the site or a social profile.
      // A row with none of them has nothing to personalise a sentence with.
      const website = text(row[cols.website]).trim();
      const facebook = text(row[cols.facebook]).trim();
      const instagram = text(row[cols.instagram]).trim();
      if (mode === 'PROFILE' && !website && !facebook && !instagram) {
        alreadyComplete++;
        continue;
      }
      const phone = text(row[cols.phone]).trim();
      // The other numbers the row already has: its own number, plus anything
      // already in morePhoneNumbers (typed by hand or found by an earlier run).
      // They are what the hunt must not report again, and what fills the cell.
      const country = phoneCountry(phone);
      let knownPhones: string[] = [];
      if (mode === 'PHONE') {
        const morePhones = cols.morePhones === -1 ? '' : text(row[cols.morePhones]);
        knownPhones = [...new Set([...extractPhones(phone), ...extractPhones(morePhones)])].map(
          (digits) => phoneE164(digits, country),
        );
        // A cell already at the limit has no room for another number.
        if (knownPhones.length >= MORE_PHONE_NUMBERS_LIMIT) {
          phonesFull++;
          continue;
        }
        // Nothing to search with: every query would be a guess with no anchor.
        if (!website && !facebook && !instagram && !phone && !rowAddress(row, cols)) {
          nothingToSearch++;
          continue;
        }
      }
      const fp = fingerprint(row, cols);
      if (seen.has(fp)) continue;
      seen.add(fp);
      const domainCountsKey = domainCounts.get(hostOf(website)) ?? 1;
      queued.push({
        fingerprint: fp,
        // The sheet row the facts belong to: a push finds the profile by it.
        rowIndex: i + 2,
        input: {
          title,
          website,
          address: rowAddress(row, cols) ?? '',
          phone,
          category: text(row[cols.category]).trim(),
          facebook,
          instagram,
          sharedDomainCount: domainCountsKey,
          ...(mode === 'DEEPEN' ? { knownEmails: known } : {}),
          ...(mode === 'PHONE' ? { knownPhones, country } : {}),
        },
      });
    }

    const job = await this.prisma.emailFinderJob.upsert({
      where: {
        userId_spreadsheetId_sheetTitle_mode: { userId, spreadsheetId, sheetTitle, mode },
      },
      create: { userId, spreadsheetId, sheetTitle, mode },
      update: {},
    });
    // Deepen and Phone Hunter are switches: starting one turns it on, whatever
    // state it was left in (a paused switch would otherwise flip itself back off
    // the moment it was turned on).
    const switchMode = mode === 'DEEPEN' || mode === 'PHONE';
    if (job.status === 'DONE' || (switchMode && job.status !== 'RUNNING')) {
      // DONE starts over; a stopping note belongs to an earlier run.
      await this.prisma.emailFinderJob.update({
        where: { id: job.id },
        data: { status: 'RUNNING', finishedAt: null, note: null },
      });
    }
    // Create the output columns as soon as a sheet is selected, even if no address is found.
    // Profile mode writes no column at all: its output is the row's profile.
    if (mode !== 'PROFILE') await this.writeToSheet(job, []);

    // Upgrade pre-v2 identities in place so existing pending work remains writable.
    const existingRows = await this.prisma.emailFinderRow.findMany({
      where: { jobId: job.id },
      select: { id: true, fingerprint: true, input: true, rowIndex: true },
    });
    const fingerprints = new Set(existingRows.map((r) => r.fingerprint));
    const inputColumns = findColumns(['title', 'phone', 'website', 'address']);
    for (const row of existingRows) {
      const input = row.input as unknown as FinderRowInput;
      const upgraded = fingerprint(
        [input.title, input.phone, input.website, input.address],
        inputColumns,
      );
      if (row.fingerprint !== upgraded && !fingerprints.has(upgraded)) {
        await this.prisma.emailFinderRow.updateMany({
          where: { id: row.id, fingerprint: row.fingerprint, status: { not: 'CLAIMED' } },
          data: { fingerprint: upgraded },
        });
        fingerprints.add(upgraded);
      }
      // Rows queued before this column existed get their sheet row now, so the
      // Status cell's push can find their profile.
      const sheetRow = rowIndexByFingerprint.get(row.fingerprint);
      if (row.rowIndex === null && sheetRow) {
        await this.prisma.emailFinderRow.update({
          where: { id: row.id },
          data: { rowIndex: sheetRow },
        });
      }
    }
    await this.prisma.emailFinderRow.updateMany({
      where: {
        jobId: job.id,
        researchComplete: false,
        status: { in: ['CONTACT_FORM', 'NOT_FOUND'] },
      },
      data: { status: 'PENDING', attempts: 0, writtenAt: null },
    });

    for (let i = 0; i < queued.length; i += 1000) {
      await this.prisma.emailFinderRow.createMany({
        data: queued.slice(i, i + 1000).map((q) => ({
          jobId: job.id,
          fingerprint: q.fingerprint,
          input: q.input as never,
          rowIndex: q.rowIndex,
        })),
        skipDuplicates: true,
      });
    }
    await this.redis.client.set(`email-finder:job:${job.id}:had-email`, String(alreadyHadEmail));
    if (mode === 'DEEPEN') {
      await this.redis.client.set(
        `email-finder:job:${job.id}:deepen-skips`,
        JSON.stringify({ alreadyDeep, noAddress }),
      );
    }
    if (mode === 'PHONE') {
      await this.redis.client.set(
        `email-finder:job:${job.id}:phone-skips`,
        JSON.stringify({ full: phonesFull, nothingToSearch }),
      );
    }
    // Both skips are worth a line: "nothing queued" has two very different
    // causes, and the counter that cannot be seen from the tab is the one a
    // confused user asks about.
    this.logger.log(
      `${mode} "${sheetTitle}": queued ${queued.length} row(s); ` +
        (mode === 'DEEPEN'
          ? `${alreadyDeep} already researched for every address, ${noAddress} with no address yet.`
          : mode === 'PHONE'
            ? `${phonesFull} already at ${MORE_PHONE_NUMBERS_LIMIT} numbers, ${nothingToSearch} with nothing to search by.`
            : `${alreadyHadEmail} already had an email, ${alreadyComplete} already complete.`),
    );
    this.scheduleFlush(job.id, 100);
    await this.finishIfComplete(job.id);
    return this.status(userId, spreadsheetId, sheetTitle, mode);
  }

  /**
   * Fingerprints of the tab's rows the collect-every-address engine finished:
   * address-hunt rows FOUND with complete research since COLLECT_ALL_SINCE.
   * (Rows Deepen itself finished are its own job's rows already, so queuing
   * them again is a no-op.)
   */
  private async deepFingerprints(
    userId: string,
    spreadsheetId: string,
    sheetTitle: string,
  ): Promise<Set<string>> {
    const rows = await this.prisma.emailFinderRow.findMany({
      where: {
        job: { userId, spreadsheetId, sheetTitle, mode: 'EMAIL' },
        status: 'FOUND',
        researchComplete: true,
        updatedAt: { gte: COLLECT_ALL_SINCE },
      },
      select: { fingerprint: true },
    });
    return new Set(rows.map((r) => r.fingerprint));
  }

  /** Deepen's own figures for the Dial page switch. */
  private async deepenStatus(jobId: string) {
    const [skips, added, waitingBehind] = await Promise.all([
      this.redis.client.get(`email-finder:job:${jobId}:deepen-skips`).catch(() => null),
      this.prisma.emailFinderRow.findMany({
        where: { jobId, status: 'FOUND', email: { not: null } },
        select: { email: true },
      }),
      // Deepen yields to every other queued row (see claim()).
      this.prisma.emailFinderRow.count({
        where: { status: 'PENDING', job: { status: 'RUNNING', mode: { not: 'DEEPEN' } } },
      }),
    ]);
    const parsed = (() => {
      try {
        return JSON.parse(skips ?? '{}') as { alreadyDeep?: number; noAddress?: number };
      } catch {
        return {};
      }
    })();
    return {
      alreadyDeep: Number(parsed.alreadyDeep ?? 0),
      noAddress: Number(parsed.noAddress ?? 0),
      addressesAdded: added.reduce((n, r) => n + extractEmails(r.email).length, 0),
      waitingBehind,
    };
  }

  /** Phone Hunter's own figures for the Dial page switch. */
  private async phoneStatus(jobId: string) {
    const [skips, found, waitingBehind] = await Promise.all([
      this.redis.client.get(`email-finder:job:${jobId}:phone-skips`).catch(() => null),
      this.prisma.emailFinderRow.findMany({
        where: { jobId, status: 'FOUND', phones: { not: null } },
        select: { phones: true },
      }),
      // Phone Hunter yields to the address hunt (see claim()).
      this.prisma.emailFinderRow.count({
        where: {
          status: 'PENDING',
          job: { status: 'RUNNING', mode: { notIn: ['PHONE', 'DEEPEN'] } },
        },
      }),
    ]);
    const parsed = (() => {
      try {
        return JSON.parse(skips ?? '{}') as { full?: number; nothingToSearch?: number };
      } catch {
        return {};
      }
    })();
    return {
      rowsDone: found.length,
      numbersAdded: found.reduce((n, r) => n + extractPhones(r.phones).length, 0),
      withoutNewNumbers: await this.prisma.emailFinderRow.count({
        where: { jobId, status: 'NOT_FOUND' },
      }),
      full: Number(parsed.full ?? 0),
      nothingToSearch: Number(parsed.nothingToSearch ?? 0),
      cellLimit: MORE_PHONE_NUMBERS_LIMIT,
      waitingBehind,
    };
  }

  async status(
    userId: string,
    spreadsheetId: string,
    sheetTitle: string,
    mode: FinderMode = 'EMAIL',
  ): Promise<EmailFinderStatusDto> {
    const job = await this.prisma.emailFinderJob.findUnique({
      where: {
        userId_spreadsheetId_sheetTitle_mode: { userId, spreadsheetId, sheetTitle, mode },
      },
    });
    const lastSeen = await this.redis.client.get(WORKER_SEEN_KEY).catch(() => null);
    const workerOnline = Boolean(lastSeen && Date.now() - Date.parse(lastSeen) < WORKER_ONLINE_MS);
    if (!job) {
      return {
        jobId: null,
        status: null,
        total: 0,
        done: 0,
        found: 0,
        contactForms: 0,
        alreadyHadEmail: 0,
        workerOnline,
        workerLastSeen: lastSeen,
      };
    }
    const groups = await this.prisma.emailFinderRow.groupBy({
      by: ['status'],
      where: { jobId: job.id },
      _count: { _all: true },
    });
    const count = (s: string) => groups.find((g) => g.status === s)?._count._all ?? 0;
    const total = groups.reduce((n, g) => n + g._count._all, 0);
    const had = await this.redis.client
      .get(`email-finder:job:${job.id}:had-email`)
      .catch(() => null);
    const issues = await this.prisma.emailFinderRow.findMany({
      where: {
        jobId: job.id,
        notes: { not: null },
        // Deepen's NOT_FOUND only means "nothing beyond what's on file": not an
        // issue. Phone Hunter's means the same for numbers.
        status: {
          in:
            mode === 'DEEPEN' || mode === 'PHONE'
              ? ['RETRY', 'FAILED']
              : ['RETRY', 'FAILED', 'NOT_FOUND'],
        },
      },
      orderBy: { updatedAt: 'desc' },
      take: 5,
      select: { input: true, notes: true },
    });
    const finds = await this.prisma.emailFinderRow.findMany({
      // Phone Hunter rows are "found" on numbers, not addresses.
      where: {
        jobId: job.id,
        status: 'FOUND',
        ...(mode === 'PHONE' ? { phones: { not: null } } : { email: { not: null } }),
      },
      orderBy: { updatedAt: 'desc' },
      take: RECENT_FINDS,
      select: FIND_FIELDS,
    });
    // Profile mode's "found" rows carry a profile instead of an address; the
    // Dial button shows that count, so it is not reported as nothing found.
    const withProfile =
      mode === 'PROFILE'
        ? await this.prisma.emailFinderRow.count({ where: { jobId: job.id, status: 'FOUND' } })
        : undefined;
    return {
      jobId: job.id,
      status: job.status as EmailFinderJobStatus,
      total,
      done: FINAL.reduce((n, s) => n + count(s), 0),
      found: count('FOUND'),
      contactForms: count('CONTACT_FORM'),
      alreadyHadEmail: Number(had ?? 0),
      retrying: count('RETRY'),
      failed: count('FAILED'),
      issues: issues.map((r) => ({
        school: (r.input as unknown as FinderRowInput).title,
        note: r.notes ?? '',
      })),
      recentFinds: finds.map((r) => toFind(r, job)),
      withProfile,
      ...(mode === 'DEEPEN' ? { deepen: await this.deepenStatus(job.id) } : {}),
      ...(mode === 'PHONE' ? { phones: await this.phoneStatus(job.id) } : {}),
      note: job.note,
      workerOnline,
      workerLastSeen: lastSeen,
    };
  }

  async setStatus(userId: string, jobId: string, status: 'RUNNING' | 'PAUSED' | 'CANCELLED') {
    const job = await this.prisma.emailFinderJob.findFirst({ where: { id: jobId, userId } });
    if (!job) throw new NotFoundException('No email finder job with that id.');
    await this.prisma.emailFinderJob.update({
      where: { id: jobId },
      // Resuming clears the reason the job stopped; the words would be a lie
      // once it runs again.
      data: { status, ...(status === 'RUNNING' ? { note: null, finishedAt: null } : {}) },
    });
    return this.status(userId, job.spreadsheetId, job.sheetTitle, job.mode as FinderMode);
  }

  // ── Worker on the user's PC ───────────────────────────────────────────────

  async heartbeat(): Promise<void> {
    await this.redis.client.set(WORKER_SEEN_KEY, new Date().toISOString(), 'EX', 3600);
  }

  async claim(
    max: number,
  ): Promise<{ id: string; leaseToken: string; input: FinderRowInput; mode: FinderMode }[]> {
    await this.heartbeat();
    await this.prisma.emailFinderRow.updateMany({
      where: { status: 'RETRY', nextAttemptAt: { lte: new Date() } },
      data: { status: 'PENDING', nextAttemptAt: null },
    });
    const stale = new Date(Date.now() - CLAIM_TIMEOUT_MS);
    // Rows a crashed or closed worker never finished go back in the queue.
    await this.prisma.emailFinderRow.updateMany({
      where: { status: 'CLAIMED', claimedAt: { lt: stale }, attempts: { lt: MAX_ATTEMPTS } },
      data: { status: 'PENDING', leaseToken: null },
    });
    await this.prisma.emailFinderRow.updateMany({
      where: { status: 'CLAIMED', claimedAt: { lt: stale }, attempts: { gte: MAX_ATTEMPTS } },
      data: { status: 'FAILED', notes: `Gave up after ${MAX_ATTEMPTS} tries.` },
    });

    const take = Math.min(Math.max(max, 1), 20);
    const order = [{ job: { updatedAt: 'desc' as const } }, { createdAt: 'asc' as const }];
    // Deepen rows (a second address for a school that has one) and Phone Hunter
    // rows (more numbers beside the one the sheet has) only fill the places no
    // other row wants: the address hunt, which reaches a school nobody can email
    // yet, always comes first. Of the two, numbers go before extra addresses.
    const next = await this.prisma.emailFinderRow.findMany({
      where: {
        status: 'PENDING',
        job: { status: 'RUNNING', mode: { notIn: ['DEEPEN', 'PHONE'] } },
      },
      orderBy: order,
      take,
      select: { id: true },
    });
    for (const mode of ['PHONE', 'DEEPEN'] as const) {
      if (next.length >= take) break;
      next.push(
        ...(await this.prisma.emailFinderRow.findMany({
          where: { status: 'PENDING', job: { status: 'RUNNING', mode } },
          orderBy: order,
          take: take - next.length,
          select: { id: true },
        })),
      );
    }
    if (next.length === 0) return [];
    const claimedAt = new Date();
    const leaseToken = randomUUID();
    await this.prisma.emailFinderRow.updateMany({
      where: { id: { in: next.map((r) => r.id) }, status: 'PENDING' },
      data: { status: 'CLAIMED', claimedAt, leaseToken, attempts: { increment: 1 } },
    });
    const claimed = await this.prisma.emailFinderRow.findMany({
      where: { id: { in: next.map((r) => r.id) }, status: 'CLAIMED', leaseToken },
      select: { id: true, input: true, job: { select: { mode: true } } },
    });
    return claimed.map((r) => ({
      id: r.id,
      leaseToken,
      input: r.input as unknown as FinderRowInput,
      // Enrichment rows run Engine.enrich on the worker; the address rows run
      // Engine.find, and Deepen rows Engine.deepen (a worker that predates it
      // runs Engine.find, which collects every address too). The worker decides
      // from this, so it needs no new endpoint.
      mode: (r.job?.mode as FinderMode) ?? 'EMAIL',
    }));
  }

  async submit(results: FinderResult[]): Promise<{ saved: number }> {
    await this.heartbeat();
    const jobs = new Set<string>();
    let saved = 0;
    for (const r of results) {
      if (!FINAL.includes(r.status) && r.status !== 'RETRY') continue;
      const row = await this.prisma.emailFinderRow.findFirst({
        where: {
          id: r.id,
          status: 'CLAIMED',
          leaseToken: r.leaseToken,
          job: { status: { not: 'CANCELLED' } },
        },
        select: {
          jobId: true,
          input: true,
          job: { select: { userId: true, spreadsheetId: true, sheetTitle: true, mode: true } },
        },
      });
      if (!row) continue;
      const profile = cleanProfile(r.profile);
      const mode = (row.job?.mode as FinderMode) ?? 'EMAIL';
      const phoneHunt = mode === 'PHONE';
      // A Phone Hunter row's result is numbers, not addresses: the two hunts
      // share the queue, the lease and the sheet write, not the column.
      const outcome: {
        status: FinderResult['status'];
        email?: string | null;
        phones?: string[];
        notes: string | null;
      } = phoneHunt ? this.phoneOutcome(r, row.input) : this.addressOutcome(r, mode, row.input);
      const phones = outcome.phones ?? [];
      const emailCsv = outcome.email ?? null;
      const updated = await this.prisma.emailFinderRow.updateMany({
        where: { id: r.id, status: 'CLAIMED', leaseToken: r.leaseToken },
        data: {
          status: outcome.status,
          researchComplete: r.researchComplete === true,
          nextAttemptAt:
            r.status === 'RETRY'
              ? new Date(Date.now() + Math.min(86400, Math.max(60, r.retryAfter ?? 1800)) * 1000)
              : null,
          // Deferred work has not failed; do not consume crash retry attempts.
          ...(r.status === 'RETRY' ? { attempts: { decrement: 1 } } : {}),
          // Every address, comma-separated, best first; whole addresses only
          // (see addressOutcome). Deepen rows hold only the new ones. Phone
          // Hunter rows hold no address at all: their numbers go in `phones`.
          email: emailCsv,
          ...(phoneHunt ? { phones: joinPhones(phones) } : {}),
          emailType: phoneHunt ? null : clip(r.emailType, 32),
          confidence: phoneHunt ? null : (r.confidence ?? null),
          sourceUrl: clip(r.sourceUrl, 1000),
          decisionMaker: clip(r.decisionMaker, 200),
          contactFormUrl: clip(r.contactFormUrl, 1000),
          notes: clip(outcome.notes, 1000),
          method: outcome.status === 'FOUND' ? clip(r.method, 200) : null,
          ...(cleanEnrichment(r.enrichment) ? { enrichment: cleanEnrichment(r.enrichment)! } : {}),
          // A profile is kept until a newer one replaces it; a retry or a
          // "nothing specific on the pages" result must not wipe it.
          ...(profile ? { profile: profile as unknown as Prisma.InputJsonValue } : {}),
        },
      });
      if (!updated.count) continue;
      jobs.add(row.jobId);
      saved++;
      // The primary email is the first address in the comma-separated list.
      const primaryEmail = emailCsv?.split(',')[0]?.trim() ?? null;
      const phoneFind = phoneHunt && outcome.status === 'FOUND' && phones.length > 0;
      if (row.job && ((outcome.status === 'FOUND' && primaryEmail) || phoneFind)) {
        const find = toFind(
          {
            id: r.id,
            jobId: row.jobId,
            input: row.input,
            email: emailCsv,
            emailType: clip(r.emailType, 32),
            confidence: r.confidence ?? null,
            method: clip(r.method, 200),
            sourceUrl: clip(r.sourceUrl, 1000),
            updatedAt: new Date(),
          },
          row.job,
        );
        if (row.job.mode === 'DEEPEN') find.extra = true;
        if (phoneFind) {
          find.phones = phones;
          find.kind = 'phone';
        }
        this.realtime.emailFinderFound(row.job.userId, { find });
      }
    }
    for (const jobId of jobs) this.scheduleFlush(jobId);
    return { saved };
  }

  /**
   * What a result's addresses come to: whole addresses that fit the column
   * (a cut is noted, never silent), and for Deepen only the addresses the row
   * didn't already have: none of those makes it NOT_FOUND, not FOUND.
   */
  addressOutcome(
    r: Pick<FinderResult, 'status' | 'email' | 'notes'>,
    mode: FinderMode | undefined,
    input: unknown,
  ): { status: FinderResult['status']; email: string | null; notes: string | null } {
    let addresses = extractEmails(r.email?.toLowerCase());
    let status = r.status;
    const notes: string[] = [];
    if (mode === 'DEEPEN' && status !== 'RETRY' && status !== 'FAILED') {
      const known = (input as FinderRowInput | null)?.knownEmails ?? [];
      addresses = withoutAddresses(addresses, known);
      status = addresses.length ? 'FOUND' : 'NOT_FOUND';
      if (!addresses.length) {
        notes.push(
          `No address beyond the ${known.length === 1 ? 'one' : known.length} already on file.`,
        );
      }
    }
    const { kept, dropped } = fitAddressList(addresses);
    if (dropped.length) {
      notes.push(`${dropped.length} more address(es) didn't fit: ${dropped.join(', ')}`);
      this.logger.warn(
        `Email finder: kept ${kept.length} address(es), ${dropped.length} didn't fit the 2,000-character column.`,
      );
    }
    if (r.notes?.trim()) notes.push(r.notes.trim());
    return { status, email: joinRecipients(kept), notes: notes.join(' ') || null };
  }

  /**
   * What a Phone Hunter result's numbers come to: the ones the row didn't have
   * yet, in E.164, at most one morePhoneNumbers cell's worth (10). Finding none
   * is NOT_FOUND, not FOUND: the cell would gain nothing.
   */
  phoneOutcome(
    r: Pick<FinderResult, 'status' | 'phones' | 'notes'>,
    input: unknown,
  ): { status: FinderResult['status']; phones: string[]; notes: string | null } {
    const row = input as (FinderRowInput & { country?: string }) | null;
    const known = new Set(row?.knownPhones ?? []);
    // The plan the row's own number is in: a national number the hunter found
    // ("02732 77198") belongs to it, and guessing +1 for it wrote "+10273…".
    const country = ['US', 'GB', 'AT'].includes(row?.country ?? '')
      ? (row!.country as DialingCountry)
      : undefined;
    const notes: string[] = [];
    let status = r.status;
    let numbers: string[] = [];
    if (status !== 'RETRY' && status !== 'FAILED') {
      for (const raw of r.phones ?? []) {
        const e164 = cleanPhoneE164(String(raw ?? ''), country);
        if (!e164 || known.has(e164) || numbers.includes(e164)) continue;
        numbers.push(e164);
      }
      // The cell holds at most ten, so a longer list is cut rather than dropped.
      const { kept, dropped } = limitPhones(numbers);
      numbers = kept;
      if (dropped.length) {
        notes.push(
          `${dropped.length} more number(s) didn't fit the ${MORE_PHONE_NUMBERS_LIMIT}-number cell: ${dropped.join(', ')}`,
        );
      }
      status = numbers.length ? 'FOUND' : 'NOT_FOUND';
      if (!numbers.length) {
        notes.push(
          `No number beyond the ${known.size === 1 ? 'one' : known.size} already on the row.`,
        );
      }
    }
    if (r.notes?.trim()) notes.push(r.notes.trim());
    return { status, phones: numbers, notes: notes.join(' ') || null };
  }

  // ── Writing results into the sheet ────────────────────────────────────────

  private scheduleFlush(jobId: string, delay = FLUSH_DELAY_MS): void {
    if (this.flushTimers.has(jobId)) return;
    const timer = setTimeout(() => {
      this.flushTimers.delete(jobId);
      const prev = this.flushing.get(jobId) ?? Promise.resolve();
      const run = prev
        .then(() => this.flush(jobId))
        .catch((err: unknown) => {
          this.logger.warn(
            `Email finder sheet write failed for job ${jobId}: ${(err as Error).message}`,
          );
          this.scheduleFlush(jobId, 60_000);
        });
      this.flushing.set(jobId, run);
    }, delay);
    timer.unref?.();
    this.flushTimers.set(jobId, timer);
  }

  async flush(jobId: string): Promise<void> {
    const job = await this.prisma.emailFinderJob.findUnique({ where: { id: jobId } });
    if (!job || job.status === 'CANCELLED') return;
    const rows = await this.prisma.emailFinderRow.findMany({
      where: { jobId, writtenAt: null, status: { in: FINAL } },
    });
    // Profile mode writes no column: its output stays in the row, where the
    // Status-cell push reads it.
    if (job.mode !== 'PROFILE') {
      const useful = rows.filter((r) =>
        job.mode === 'PHONE'
          ? Boolean(r.phones)
          : Boolean(
              r.email || r.contactFormUrl || r.decisionMaker || cleanEnrichment(r.enrichment),
            ),
      );
      if (useful.length > 0) {
        try {
          await this.writeToSheet(job, useful);
        } catch (err) {
          if (await this.stopIfSheetUnreachable(job, err)) return;
          throw err;
        }
      }
    }
    if (rows.length > 0) {
      await this.prisma.emailFinderRow.updateMany({
        where: { id: { in: rows.map((r) => r.id) } },
        data: { writtenAt: new Date() },
      });
    }
    await this.finishIfComplete(jobId);
  }

  /**
   * The destination workbook can no longer be opened by the account that wrote
   * it. Retrying is pointless — every flush would fail the same way, once a
   * minute, forever — so the queued jobs of that spreadsheet are cancelled with
   * the reason kept on them. The rows themselves are untouched: picking the tab
   * again once the account is reconnected restarts the job where it left off.
   */
  private async stopIfSheetUnreachable(
    job: { id: string; userId: string; spreadsheetId: string },
    err: unknown,
  ): Promise<boolean> {
    if (!isNoAccessError(err)) return false;
    const note =
      'Stopped: this Google account cannot access the destination spreadsheet. ' +
      'Reconnect the account in Settings → Google Sheets & Gmail, then pick the tab again.';
    const stopped = await this.prisma.emailFinderJob.updateMany({
      where: {
        userId: job.userId,
        spreadsheetId: job.spreadsheetId,
        status: { in: ['RUNNING', 'PAUSED'] },
      },
      data: { status: 'CANCELLED', finishedAt: new Date(), note },
    });
    this.logger.warn(
      `Email finder: spreadsheet ${job.spreadsheetId} is no longer accessible; ` +
        `stopped ${stopped.count} job(s) on it.`,
    );
    return true;
  }

  private async writeToSheet(
    job: { userId: string; spreadsheetId: string; sheetTitle: string; mode?: string },
    results: {
      id?: string;
      fingerprint: string;
      enrichment?: unknown;
      email: string | null;
      emailType: string | null;
      sourceUrl: string | null;
      decisionMaker: string | null;
      contactFormUrl: string | null;
      /** Phone Hunter rows: the numbers found, comma-separated in E.164. */
      phones?: string | null;
    }[],
  ): Promise<void> {
    // The tab's list is the access check: it comes from whichever account can
    // open the workbook, and its result tells us the tab still exists.
    const open = await this.sheets.openSpreadsheet(job.userId, job.spreadsheetId, (token) =>
      this.sheets.fetchTabs(token, job.spreadsheetId),
    );
    const token = open.token;
    const tab = open.result.find((t) => t.title === job.sheetTitle);
    if (!tab) throw new Error(`tab "${job.sheetTitle}" no longer exists`);
    // Addresses that bounced are never written back into the sheet.
    const bounced =
      results.length && this.suppressions
        ? await this.suppressions.suppressed(job.userId).catch(() => new Set<string>())
        : new Set<string>();
    const sheetRows = await this.sheets.fetchRows(token, job.spreadsheetId, job.sheetTitle);
    const cols = findColumns((sheetRows[0] ?? []).map(normalizeHeader));
    // The Phone Hunter owns exactly one column; the address hunt its five.
    const phoneHunt = job.mode === 'PHONE';

    // Find or place the columns this job owns.
    const data: { range: string; values: string[][] }[] = [];
    const used: number[] = Object.values(cols).filter((i) => i !== -1);
    const place = (header: string, current: number): number => {
      if (current !== -1) return current;
      const col = firstEmptyColumn(sheetRows, used);
      used.push(col);
      data.push({
        range: a1(job.sheetTitle, `${columnLetter(col + 1)}1`),
        values: [[header]],
      });
      return col;
    };
    const at = { email: -1, emailType: -1, emailSource: -1, decisionMaker: -1, contactForm: -1 };
    let morePhones = -1;
    if (phoneHunt) {
      morePhones = place(MORE_PHONES_HEADER, cols.morePhones);
    } else {
      at.email = place(FINDER_HEADERS.email, cols.email);
      at.emailType = place(FINDER_HEADERS.emailType, cols.emailType);
      at.emailSource = place(FINDER_HEADERS.emailSource, cols.emailSource);
      at.decisionMaker = place(FINDER_HEADERS.decisionMaker, cols.decisionMaker);
      at.contactForm = place(FINDER_HEADERS.contactForm, cols.contactForm);
    }
    const widest = Math.max(morePhones, ...Object.values(at)) + 1;
    if (widest > tab.columnCount) {
      await this.sheets.appendColumns(
        token,
        job.spreadsheetId,
        tab.sheetId,
        widest - tab.columnCount,
      );
    }

    const rowByFingerprint = new Map<string, number[]>();
    sheetRows.forEach((row, i) => {
      if (i > 0 && text(row[cols.school]).trim()) {
        const fp = fingerprint(row, cols);
        rowByFingerprint.set(fp, [...(rowByFingerprint.get(fp) ?? []), i]);
      }
    });
    const rekey: { id: string; fingerprint: string }[] = [];
    /** Social cells this flush replaced in enrichment mode (for the log). */
    let overwritten = 0;
    const cell = (col: number, rowIdx: number, value: string) =>
      data.push({
        range: a1(job.sheetTitle, `${columnLetter(col + 1)}${rowIdx + 1}`),
        values: [[value]],
      });

    // Enrichment mode owns the social columns: it was asked to fill them with
    // what it verified, so an existing value is replaced rather than kept.
    // Every other column follows the address finder's rule and is only filled
    // when empty, so a typed-in email or phone number is never lost.
    const overwrite = job.mode === 'ENRICH';

    for (const r of results) {
      const indexes = rowByFingerprint.get(r.fingerprint) ?? [];
      for (const i of indexes) {
        // the row was deleted meanwhile
        const row = sheetRows[i] ?? [];
        if (phoneHunt) {
          // The numbers go after whatever the cell already holds: a number
          // typed by hand, or one an earlier run found, is never lost. They are
          // stored as E.164, which is how `phones` holds them.
          const current = text(row[morePhones]);
          const found = String(r.phones ?? '')
            .split(',')
            .map((p) => p.trim())
            .filter(Boolean);
          const next = appendPhones(current, found);
          if (next !== current) cell(morePhones, i, next);
          continue;
        }
        // Every address the finder collected goes in the cell. What is already
        // there (typed-in addresses, and any note next to them) stays as it is;
        // new addresses are added after it.
        const current = text(row[at.email]);
        const had = extractEmails(current);
        const found = withoutAddresses(extractEmails(r.email), bounced);
        if (found.length && had.length === 0) {
          cell(at.email, i, joinRecipients(found)!);
          cell(at.emailType, i, r.emailType ?? '');
          cell(at.emailSource, i, r.sourceUrl ?? '');
        } else if (found.length) {
          const next = appendAddresses(current, found);
          if (next !== current) cell(at.email, i, next);
        }
        if (r.decisionMaker && !text(row[at.decisionMaker]).trim())
          cell(at.decisionMaker, i, r.decisionMaker);
        if (r.contactFormUrl && !text(row[at.contactForm]).trim())
          cell(at.contactForm, i, r.contactFormUrl);
        // Fill the school's details into empty cells only (except the social
        // columns in enrichment mode, see above).
        const enrichment = cleanEnrichment(r.enrichment) ?? {};
        const updated = [...row];
        for (const [key, column] of ENRICHMENT_COLUMNS) {
          const col = cols[column];
          const value = enrichment[key];
          if (!value || col === -1) continue;
          const mayWrite = overwrite ? SOCIAL_COLUMNS.has(key) : !text(row[col]).trim();
          if (!mayWrite) continue;
          if (text(row[col]) === value) continue; // already correct: no API call
          cell(col, i, value);
          updated[col] = value;
          if (overwrite) overwritten++;
        }
        // A filled-in phone or website changes the row's identity: follow it, so
        // picking the tab again doesn't research the row from scratch.
        const now = fingerprint(updated, cols);
        if (r.id && now !== r.fingerprint) rekey.push({ id: r.id, fingerprint: now });
      }
    }
    if (overwrite && overwritten) {
      this.logger.log(`Enrichment replaced ${overwritten} social cell(s) in "${job.sheetTitle}".`);
    }
    for (let i = 0; i < data.length; i += 400) {
      await this.sheets.google(
        token,
        `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(job.spreadsheetId)}/values:batchUpdate`,
        'write email finder results',
        { method: 'POST', body: { valueInputOption: 'RAW', data: data.slice(i, i + 400) } },
      );
    }
    for (const r of rekey) {
      // A duplicate row may already hold that identity; then the old one stays.
      await this.prisma.emailFinderRow
        .update({ where: { id: r.id }, data: { fingerprint: r.fingerprint } })
        .catch(() => undefined);
    }
  }

  private async finishIfComplete(jobId: string): Promise<void> {
    const open = await this.prisma.emailFinderRow.count({
      where: {
        jobId,
        OR: [{ status: { in: ['PENDING', 'CLAIMED', 'RETRY'] } }, { writtenAt: null }],
      },
    });
    if (open === 0) {
      await this.prisma.emailFinderJob.updateMany({
        where: { id: jobId, status: 'RUNNING' },
        data: { status: 'DONE', finishedAt: new Date() },
      });
    }
  }
}

/** Stable identity of a sheet row: name + phone + website host. */
export function fingerprint(row: Row, cols: Columns): string {
  const title = text(row[cols.school]).trim().toLowerCase().replace(/\s+/g, ' ');
  const phone = nationalDigits(text(row[cols.phone])) ?? '';
  const host = hostOf(text(row[cols.website]));
  const address = (rowAddress(row, cols) ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
  return createHash('sha1')
    .update(`${title}|${phone}|${host}|${address}`)
    .digest('hex')
    .slice(0, 20);
}

function hostOf(url: string): string {
  const trimmed = url.trim();
  if (!trimmed) return '';
  try {
    return new URL(trimmed.includes('//') ? trimmed : `https://${trimmed}`).hostname
      .toLowerCase()
      .replace(/^(www|m)\./, '');
  } catch {
    return '';
  }
}

const FIND_FIELDS = {
  id: true,
  jobId: true,
  input: true,
  email: true,
  emailType: true,
  confidence: true,
  method: true,
  sourceUrl: true,
  phones: true,
  updatedAt: true,
} as const;

function toFind(
  r: {
    id: string;
    jobId: string;
    input: unknown;
    email: string | null;
    emailType: string | null;
    confidence: number | null;
    method: string | null;
    sourceUrl: string | null;
    /** Phone Hunter rows: the numbers found, comma-separated in E.164. */
    phones?: string | null;
    updatedAt: Date;
  },
  job: { spreadsheetId: string; sheetTitle: string },
): EmailFinderFindDto {
  const phones = String(r.phones ?? '')
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
  return {
    rowId: r.id,
    jobId: r.jobId,
    spreadsheetId: job.spreadsheetId,
    sheetTitle: job.sheetTitle,
    school: (r.input as FinderRowInput | null)?.title ?? '',
    email: r.email ?? '',
    emailType: r.emailType,
    confidence: r.confidence,
    method: r.method,
    sourceUrl: r.sourceUrl,
    foundAt: r.updatedAt.toISOString(),
    ...(phones.length ? { phones, kind: 'phone' as const } : {}),
  };
}

function clip(value: string | null | undefined, max: number): string | null {
  const v = value?.trim();
  return v ? v.slice(0, max) : null;
}
