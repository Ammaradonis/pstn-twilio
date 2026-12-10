/**
 * WhatsApp outreach, run on the A20e.
 *
 * The dashboard starts a run for a tab; this service turns every row whose
 * Status cell names a chosen tag into one thread per phone number — the row's
 * own phoneNumber and every number in its morePhoneNumbers cell — each with its
 * wa.me link (digits only: wa.me does not accept a "+") and the first DM of
 * that tag's sequence. The worker on the user's PC claims one DM at a time,
 * opens the link on the phone, taps Send, and reports what the screen showed.
 * The API keeps the schedule: the daily and hourly limits the dashboard edits,
 * the gap between two DMs, the local sending window, and the day each later
 * step is due.
 *
 * The sequence is a paraphrase of the email sequence for the same tag, written
 * for a chat: no links (the demo number is the proof), short messages, one
 * question at the end. The facts come from the row itself and from what the
 * finder learned about the school (programme, rating, hours, owner's name),
 * snapshotted when the thread is queued.
 *
 * Sending WhatsApp DMs from a personal account is against WhatsApp's terms and
 * can get that account banned; the limits exist so a run looks like a person
 * working through a list, not a broadcast.
 */

import { randomUUID } from 'crypto';

import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  TAG_WHATSAPP_SEQUENCE,
  WHATSAPP_DAILY_LIMIT_DEFAULT,
  WHATSAPP_GAP_SECONDS_DEFAULT,
  WHATSAPP_HOURLY_LIMIT_DEFAULT,
  WHATSAPP_LIMITS,
  WHATSAPP_MAX_CHARS,
  WHATSAPP_MIN_STEP_GAP_MS,
  WHATSAPP_SEQUENCE_LENGTH,
  WHATSAPP_STEP_HOURS,
  WHATSAPP_TAGS,
  WHATSAPP_TIME_ZONE_DEFAULT,
  WHATSAPP_WINDOW_DEFAULT,
  whatsappLinkProblem,
  whatsappSequenceFor,
  waLink,
  type CallStatusTag,
  type WhatsAppClaimDto,
  type WhatsAppClaimResponseDto,
  type WhatsAppDmDto,
  type WhatsAppPreviewDto,
  type WhatsAppResultDto,
  type WhatsAppRunStatus,
  type WhatsAppSettingsDto,
  type WhatsAppStartDto,
  type WhatsAppStatusDto,
  type WhatsAppThreadDto,
  type WhatsAppThreadStatus,
  type WhatsAppTotalsDto,
} from '@pstn-twilio/shared';

import { PrismaService } from '../prisma/prisma.service';
import { RealtimeService } from '../realtime/realtime.service';
import { RedisService } from '../redis/redis.service';

import { fingerprint } from './email-finder.service';
import type { Region } from './follow-up-sequences';
import { parseStatusCell } from './follow-up-vars';
import { cleanProfile, type SchoolProfile } from './school-profile';
import {
  findColumns,
  SheetsService,
  SheetsUnavailableError,
  text,
  type Row,
} from './sheets.service';
import { extractPhones, normalizeHeader, phoneCountry, phoneE164 } from './sheets.util';
import { sendingWait, startOfLocalDay, type SendingWindow } from './whatsapp-schedule';
import {
  hasWhatsAppSequence,
  loadWhatsAppSequence,
  renderWhatsAppDm,
  renderWhatsAppPreview,
  templateProblems,
  type WhatsAppVars,
} from './whatsapp-sequences';
import { whatsappVars } from './whatsapp-vars';

const WORKER_SEEN_KEY = 'whatsapp:worker:last-seen';
const WORKER_ONLINE_MS = 2 * 60_000;
const CLAIM_TIMEOUT_MS = 10 * 60_000;
const MAX_CLAIM = 5;
const MAX_ATTEMPTS = 3;
const RETRY_DELAY_MS = 60 * 60_000;
const RECENT = 12;

/** The thread fields every helper here reads (Prisma returns more). */
interface ThreadRow {
  id: string;
  rowIndex: number;
  school: string;
  numberE164: string;
  link: string;
  kind: string;
  tag: string;
  sequenceKey: string;
  status: string;
  step: number;
  nextAt: Date | null;
  sentAt: Date | null;
  notes: string | null;
  via: string | null;
  attempts: number;
  vars: unknown;
  message?: string | null;
}

@Injectable()
export class WhatsAppService {
  private readonly logger = new Logger(WhatsAppService.name);
  private readonly starting = new Map<string, Promise<WhatsAppStatusDto>>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly sheets: SheetsService,
    private readonly redis: RedisService,
    private readonly realtime: RealtimeService,
  ) {}

  // ── settings ──────────────────────────────────────────────────────────────

  /** The user's limits, created on first read so the dashboard has numbers. */
  async settings(userId: string): Promise<WhatsAppSettingsDto> {
    const row = await this.prisma.whatsAppSettings.upsert({
      where: { userId },
      create: {
        userId,
        dailyLimit: WHATSAPP_DAILY_LIMIT_DEFAULT,
        hourlyLimit: WHATSAPP_HOURLY_LIMIT_DEFAULT,
        gapSeconds: WHATSAPP_GAP_SECONDS_DEFAULT,
        windowStart: WHATSAPP_WINDOW_DEFAULT.start,
        windowEnd: WHATSAPP_WINDOW_DEFAULT.end,
        timeZone: WHATSAPP_TIME_ZONE_DEFAULT,
      },
      update: {},
    });
    return toSettings(row);
  }

  async saveSettings(
    userId: string,
    patch: Partial<WhatsAppSettingsDto>,
  ): Promise<WhatsAppSettingsDto> {
    const current = await this.settings(userId);
    const next = mergeSettings(current, patch);
    const row = await this.prisma.whatsAppSettings.update({ where: { userId }, data: next });
    return toSettings(row);
  }

  // ── the run ───────────────────────────────────────────────────────────────

  /**
   * Start (or re-scan) a tab's run. A switch: whatever the run was left as, it
   * is RUNNING with the tags and limits given now, and every row whose Status
   * names one of those tags gets its threads queued.
   */
  start(userId: string, dto: WhatsAppStartDto): Promise<WhatsAppStatusDto> {
    const key = JSON.stringify([userId, dto.spreadsheetId, dto.sheetTitle]);
    const existing = this.starting.get(key);
    if (existing) return existing;
    const run = this.startTab(userId, dto).finally(() => this.starting.delete(key));
    this.starting.set(key, run);
    return run;
  }

  private async startTab(userId: string, dto: WhatsAppStartDto): Promise<WhatsAppStatusDto> {
    const settings = dto.settings
      ? await this.saveSettings(userId, dto.settings)
      : await this.settings(userId);
    const tags = (dto.tags?.length ? dto.tags : WHATSAPP_TAGS).filter(
      (tag) => TAG_WHATSAPP_SEQUENCE[tag],
    );
    if (tags.length === 0) {
      throw new SheetsUnavailableError('Pick at least one status tag to message.');
    }

    const rows = await this.sheets
      .openSpreadsheet(userId, dto.spreadsheetId, (token) =>
        this.sheets.fetchRows(token, dto.spreadsheetId, dto.sheetTitle),
      )
      .then((open) => open.result);
    const headers = (rows[0] ?? []).map(normalizeHeader);
    const cols = findColumns(headers);
    if (cols.school === -1) {
      throw new SheetsUnavailableError(
        `"${dto.sheetTitle}" needs a title (school name) column in row 1 for WhatsApp outreach.`,
      );
    }
    const facts = await this.rowFacts(userId, dto.spreadsheetId, dto.sheetTitle);

    type NewThread = {
      fingerprint: string;
      rowIndex: number;
      school: string;
      numberE164: string;
      link: string;
      kind: 'primary' | 'more';
      tag: CallStatusTag;
      sequenceKey: string;
      vars: WhatsAppVars;
    };
    const threads: NewThread[] = [];
    const coverage = {
      rows: 0,
      rowsWithTag: 0,
      numbers: 0,
      primary: 0,
      more: 0,
      withoutNumber: 0,
      withoutTag: 0,
      duplicateNumbers: 0,
    };
    // One chat per number for the whole run: two rows that share a number (a
    // second location, a duplicate listing) must not message it twice.
    const seen = new Set<string>();
    const seenNumbers = new Set<string>();
    for (let i = 1; i < rows.length; i++) {
      const row = rows[i] ?? [];
      const title = text(row[cols.school]).trim();
      if (!title) continue;
      coverage.rows++;
      const parsed = parseStatusCell(cols.status === -1 ? '' : text(row[cols.status]));
      const picked = whatsappSequenceFor(parsed.tags);
      if (!picked) {
        coverage.withoutTag++;
        continue;
      }
      coverage.rowsWithTag++;
      if (!tags.includes(picked.tag)) continue;
      const phoneCell = cols.phone === -1 ? '' : text(row[cols.phone]);
      const moreCell = cols.morePhones === -1 ? '' : text(row[cols.morePhones]);
      const country = phoneCountry(phoneCell);
      // Both cells: the row's own line first, then every other number the
      // Phone Hunter found. The same number twice is still one chat.
      const numbers: { e164: string; kind: 'primary' | 'more' }[] = [];
      for (const [cell, kind] of [
        [phoneCell, 'primary'],
        [moreCell, 'more'],
      ] as const) {
        for (const national of extractPhones(cell)) {
          const e164 = phoneE164(national, country);
          if (numbers.some((n) => n.e164 === e164)) continue;
          numbers.push({ e164, kind });
        }
      }
      if (numbers.length === 0) {
        coverage.withoutNumber++;
        continue;
      }
      const region: Region = numbers[0]!.e164.startsWith('+44') ? 'UK' : 'US';
      const fp = fingerprint(row, cols);
      const known = facts.get(i + 1);
      for (const number of numbers) {
        const link = waLink(number.e164, region === 'UK' ? 'GB' : 'US');
        if (!link || whatsappLinkProblem(link)) continue;
        const threadKey = `${fp}|${number.e164}`;
        if (seen.has(threadKey)) continue;
        seen.add(threadKey);
        if (seenNumbers.has(number.e164)) {
          // Another row already holds this number: one chat, one sequence.
          coverage.duplicateNumbers++;
          continue;
        }
        seenNumbers.add(number.e164);
        coverage.numbers++;
        coverage[number.kind]++;
        threads.push({
          fingerprint: fp,
          rowIndex: i + 1,
          school: title.slice(0, 200),
          numberE164: number.e164,
          link,
          kind: number.kind,
          tag: picked.tag,
          sequenceKey: picked.key,
          vars: whatsappVars({
            headers,
            row,
            sheetTitle: dto.sheetTitle,
            region,
            numberE164: number.e164,
            decisionMaker: known?.decisionMaker,
            profile: known?.profile,
          }),
        });
      }
    }

    const run = await this.prisma.whatsAppRun.upsert({
      where: {
        userId_spreadsheetId_sheetTitle: {
          userId,
          spreadsheetId: dto.spreadsheetId,
          sheetTitle: dto.sheetTitle,
        },
      },
      create: {
        userId,
        spreadsheetId: dto.spreadsheetId,
        sheetTitle: dto.sheetTitle,
        tags: tags as unknown as Prisma.InputJsonValue,
        ...snapshot(settings),
        coverage: coverage as unknown as Prisma.InputJsonValue,
      },
      update: {
        tags: tags as unknown as Prisma.InputJsonValue,
        ...snapshot(settings),
        coverage: coverage as unknown as Prisma.InputJsonValue,
        status: 'RUNNING',
        finishedAt: null,
      },
    });
    // One run at a time on the phone: starting this tab pauses another tab's run
    // rather than leaving two RUNNING runs that only one of them can send.
    await this.prisma.whatsAppRun.updateMany({
      where: { userId, status: 'RUNNING', id: { not: run.id } },
      data: { status: 'PAUSED' },
    });
    // A re-scan retries what the phone could not finish before (not the ones a
    // human has to look at), so turning the switch on is never a no-op.
    await this.prisma.whatsAppThread.updateMany({
      where: { runId: run.id, status: 'FAILED', attempts: { lt: MAX_ATTEMPTS } },
      data: { status: 'PENDING', nextAt: null, notes: null },
    });
    for (let i = 0; i < threads.length; i += 500) {
      await this.prisma.whatsAppThread.createMany({
        data: threads.slice(i, i + 500).map((t) => ({
          runId: run.id,
          fingerprint: t.fingerprint,
          rowIndex: t.rowIndex,
          school: t.school,
          numberE164: t.numberE164,
          link: t.link,
          kind: t.kind,
          tag: t.tag,
          sequenceKey: t.sequenceKey,
          vars: t.vars as unknown as Prisma.InputJsonValue,
        })),
        skipDuplicates: true,
      });
    }
    // Numbers already waiting get the facts found since they were queued, so a
    // Personalize run before this one makes every later DM use the programme.
    for (const thread of threads.slice(0, 400)) {
      await this.prisma.whatsAppThread.updateMany({
        where: {
          runId: run.id,
          fingerprint: thread.fingerprint,
          numberE164: thread.numberE164,
          step: { lt: 1 },
          status: 'PENDING',
        },
        data: { vars: thread.vars as unknown as Prisma.InputJsonValue, school: thread.school },
      });
    }
    const open = await this.prisma.whatsAppThread.count({
      where: { runId: run.id, ...openThreadWhere() },
    });
    this.logger.log(
      `WhatsApp "${dto.sheetTitle}": ${threads.length} new thread(s) from ${coverage.rowsWithTag} row(s) with a tag; ` +
        `${open} open in the run, ${coverage.withoutTag} without a tag, ${coverage.withoutNumber} without a number.`,
    );
    return this.status(userId, dto.spreadsheetId, dto.sheetTitle);
  }

  /** Owner's name and programme per sheet row, from what the finder already learned. */
  private async rowFacts(
    userId: string,
    spreadsheetId: string,
    sheetTitle: string,
  ): Promise<Map<number, { decisionMaker: string | null; profile: SchoolProfile | null }>> {
    const rows = await this.prisma.emailFinderRow
      .findMany({
        where: {
          rowIndex: { not: null },
          job: { userId, spreadsheetId, sheetTitle },
          OR: [{ decisionMaker: { not: null } }, { profile: { not: Prisma.DbNull } }],
        },
        orderBy: { updatedAt: 'desc' },
        select: { rowIndex: true, decisionMaker: true, profile: true },
      })
      .catch(() => []);
    const out = new Map<number, { decisionMaker: string | null; profile: SchoolProfile | null }>();
    for (const row of rows) {
      const index = row.rowIndex ?? 0;
      if (!index || out.has(index)) continue;
      out.set(index, { decisionMaker: row.decisionMaker, profile: cleanProfile(row.profile) });
    }
    return out;
  }

  async status(
    userId: string,
    spreadsheetId: string,
    sheetTitle: string,
  ): Promise<WhatsAppStatusDto> {
    const run = await this.prisma.whatsAppRun.findUnique({
      where: { userId_spreadsheetId_sheetTitle: { userId, spreadsheetId, sheetTitle } },
    });
    const settings = await this.settings(userId);
    const worker = await this.workerStatus();
    if (!run) {
      return {
        runId: null,
        status: null,
        tags: [],
        settings,
        totals: emptyTotals(),
        today: {
          sent: 0,
          limit: settings.dailyLimit,
          remaining: settings.dailyLimit,
          lastHour: 0,
          hourlyLimit: settings.hourlyLimit,
          nextAt: null,
          waitReason: null,
        },
        steps: [],
        coverage: {
          rows: 0,
          rowsWithTag: 0,
          numbers: 0,
          primary: 0,
          more: 0,
          withoutNumber: 0,
          withoutTag: 0,
          duplicateNumbers: 0,
        },
        recent: [],
        workerOnline: worker.online,
        workerLastSeen: worker.lastSeen,
        startedAt: null,
        updatedAt: null,
      };
    }
    const [groups, stepGroups, recent, counts] = await Promise.all([
      this.prisma.whatsAppThread.groupBy({
        by: ['status'],
        where: { runId: run.id },
        _count: { _all: true },
      }),
      this.prisma.whatsAppThread.groupBy({
        by: ['step'],
        where: { runId: run.id },
        _count: { _all: true },
      }),
      this.prisma.whatsAppThread.findMany({
        where: { runId: run.id },
        orderBy: { updatedAt: 'desc' },
        take: RECENT,
      }),
      this.dayCounts(userId, run.timeZone),
    ]);
    const count = (status: string) => groups.find((g) => g.status === status)?._count._all ?? 0;
    const finished = await this.prisma.whatsAppThread.count({
      where: { runId: run.id, step: { gte: WHATSAPP_SEQUENCE_LENGTH } },
    });
    const coverage = (run.coverage ?? {}) as Record<string, number>;
    const recentThreads = recent.map((t) => toThreadDto(t as ThreadRow));
    const now = new Date();
    const wait = sendingWait({
      at: now,
      timeZone: settings.timeZone,
      window: { start: settings.windowStart, end: settings.windowEnd },
      gapSeconds: settings.gapSeconds,
      dailyLimit: settings.dailyLimit,
      hourlyLimit: settings.hourlyLimit,
      sentToday: counts.sent,
      sentLastHour: counts.lastHour,
      lastSentAt: counts.lastSentAt,
    });
    const totals: WhatsAppTotalsDto = {
      threads: groups.reduce((n, g) => n + g._count._all, 0),
      rows: Number(coverage.rowsWithTag ?? 0),
      queued: count('PENDING') + count('SENDING'),
      sent: count('SENT'),
      replied: count('REPLIED'),
      notOnWhatsApp: count('NOT_ON_WHATSAPP'),
      invalidNumber: count('INVALID_NUMBER'),
      held: count('HELD'),
      failed: count('FAILED'),
      finished,
    };
    return {
      runId: run.id,
      status: run.status as WhatsAppRunStatus,
      tags: asTags(run.tags),
      settings,
      totals,
      today: {
        sent: counts.sent,
        limit: settings.dailyLimit,
        remaining: Math.max(0, settings.dailyLimit - counts.sent),
        lastHour: counts.lastHour,
        hourlyLimit: settings.hourlyLimit,
        nextAt:
          run.status === 'RUNNING' && wait.waitSeconds > 0
            ? new Date(now.getTime() + wait.waitSeconds * 1000).toISOString()
            : null,
        waitReason: run.status === 'RUNNING' ? wait.reason : null,
      },
      steps: stepGroups
        .filter((g) => g.step > 0)
        .sort((a, b) => a.step - b.step)
        .map((g) => ({
          step: g.step,
          threads: g._count._all,
          nextAt: nextStepAtList(recentThreads, g.step),
        })),
      coverage: {
        rows: Number(coverage.rows ?? 0),
        rowsWithTag: Number(coverage.rowsWithTag ?? 0),
        numbers: Number(coverage.numbers ?? 0),
        primary: Number(coverage.primary ?? 0),
        more: Number(coverage.more ?? 0),
        withoutNumber: Number(coverage.withoutNumber ?? 0),
        withoutTag: Number(coverage.withoutTag ?? 0),
        duplicateNumbers: Number(coverage.duplicateNumbers ?? 0),
      },
      recent: recentThreads,
      workerOnline: worker.online,
      workerLastSeen: worker.lastSeen,
      startedAt: run.createdAt.toISOString(),
      updatedAt: run.updatedAt.toISOString(),
    };
  }

  async setRunStatus(
    userId: string,
    runId: string,
    status: 'RUNNING' | 'PAUSED' | 'CANCELLED',
  ): Promise<WhatsAppStatusDto> {
    const run = await this.prisma.whatsAppRun.findFirst({ where: { id: runId, userId } });
    if (!run) throw new NotFoundException('No WhatsApp run with that id.');
    await this.prisma.whatsAppRun.update({
      where: { id: runId },
      data: { status, finishedAt: status === 'CANCELLED' ? new Date() : null },
    });
    return this.status(userId, run.spreadsheetId, run.sheetTitle);
  }

  /** Give one thread another go (after a screen the phone could not read). */
  async retryThread(userId: string, threadId: string): Promise<WhatsAppStatusDto> {
    const thread = await this.prisma.whatsAppThread.findFirst({
      where: { id: threadId, run: { userId } },
      include: { run: true },
    });
    if (!thread) throw new NotFoundException('No WhatsApp thread with that id.');
    // Nothing is resent to a number that replied, refused, already took the DM
    // or finished its sequence: a retry is only for the ones the phone could not
    // finish (the dashboard offers the button for exactly those two).
    if (thread.status !== 'FAILED' && thread.status !== 'HELD') {
      throw new NotFoundException('That number is not waiting on a retry.');
    }
    await this.prisma.whatsAppThread.update({
      where: { id: threadId },
      data: { status: 'PENDING', attempts: 0, nextAt: null, notes: null },
    });
    return this.status(userId, thread.run.spreadsheetId, thread.run.sheetTitle);
  }

  // ── the sequence the dashboard previews ───────────────────────────────────

  async preview(
    userId: string,
    spreadsheetId: string,
    sheetTitle: string,
    tag: string,
  ): Promise<WhatsAppPreviewDto> {
    const pickedTag = (WHATSAPP_TAGS as readonly string[]).includes(tag)
      ? (tag as CallStatusTag)
      : null;
    const key = pickedTag ? TAG_WHATSAPP_SEQUENCE[pickedTag] : undefined;
    if (!pickedTag || !key) throw new NotFoundException(`No WhatsApp sequence for "${tag}".`);
    if (!hasWhatsAppSequence(key)) {
      throw new NotFoundException(`The WhatsApp sequence "${key}" is missing from the API build.`);
    }
    const rows = await this.sheets
      .openSpreadsheet(userId, spreadsheetId, (token) =>
        this.sheets.fetchRows(token, spreadsheetId, sheetTitle),
      )
      .then((open) => open.result);
    const headers = (rows[0] ?? []).map(normalizeHeader);
    const cols = findColumns(headers);
    // The first row that carries this tag, so the preview reads like a real
    // message; with none, a bare sample with the placeholders filled.
    let sample: { row: Row; index: number } | null = null;
    for (let i = 1; i < rows.length; i++) {
      const parsed = parseStatusCell(cols.status === -1 ? '' : text(rows[i]?.[cols.status]));
      if (parsed.tags.includes(pickedTag)) {
        sample = { row: rows[i] ?? [], index: i + 1 };
        break;
      }
    }
    const facts = await this.rowFacts(userId, spreadsheetId, sheetTitle);
    const region: Region = 'US';
    let vars = sampleVars();
    let school = 'Sample Martial Arts';
    if (sample) {
      const phoneCell = cols.phone === -1 ? '' : text(sample.row[cols.phone]);
      const national = extractPhones(phoneCell)[0];
      school = text(sample.row[cols.school]).trim() || school;
      vars = whatsappVars({
        headers,
        row: sample.row,
        sheetTitle,
        region,
        numberE164: national ? phoneE164(national, phoneCountry(phoneCell)) : '+15125550100',
        decisionMaker: facts.get(sample.index)?.decisionMaker,
        profile: facts.get(sample.index)?.profile,
      });
    }
    const messages: WhatsAppDmDto[] = renderWhatsAppPreview(key, vars, region);
    return {
      tag: pickedTag,
      key,
      school,
      personalised: Boolean(sample),
      messages,
      problems: templateProblems(key),
    };
  }

  // ── the worker on the user's PC (the A20e) ────────────────────────────────

  async heartbeat(): Promise<void> {
    await this.redis.client.set(WORKER_SEEN_KEY, new Date().toISOString(), 'EX', 3600);
  }

  private async workerStatus(): Promise<{ online: boolean; lastSeen: string | null }> {
    const lastSeen = await this.redis.client.get(WORKER_SEEN_KEY).catch(() => null);
    return {
      online: Boolean(lastSeen && Date.now() - Date.parse(lastSeen) < WORKER_ONLINE_MS),
      lastSeen,
    };
  }

  /**
   * The next DMs for the phone, if the limits allow one now.
   *
   * One claim hands over up to `max` DMs of one run, each already personalised
   * and with its link. Everything that is not "send now" is a wait with a
   * reason: paused, outside the window, the day or the hour's limit, or simply
   * too soon after the last one.
   */
  async claim(max = MAX_CLAIM): Promise<WhatsAppClaimResponseDto> {
    await this.heartbeat();
    const run = await this.prisma.whatsAppRun.findFirst({
      where: { status: 'RUNNING' },
      orderBy: { updatedAt: 'desc' },
    });
    if (!run) {
      return {
        threads: [],
        waitSeconds: 60,
        waitReason: 'no running WhatsApp outreach',
        sendable: false,
      };
    }
    const settings = await this.settings(run.userId);
    if (settings.paused) {
      return {
        threads: [],
        waitSeconds: 120,
        waitReason: 'WhatsApp outreach is paused on the dashboard',
        sendable: false,
      };
    }
    const now = new Date();
    // The limits are the user's, read fresh here: editing them in the dashboard
    // changes what a live run does, which is what the panel promises.
    const window: SendingWindow = { start: settings.windowStart, end: settings.windowEnd };
    const counts = await this.dayCounts(run.userId, settings.timeZone);
    const wait = sendingWait({
      at: now,
      timeZone: settings.timeZone,
      window,
      gapSeconds: settings.gapSeconds,
      dailyLimit: settings.dailyLimit,
      hourlyLimit: settings.hourlyLimit,
      sentToday: counts.sent,
      sentLastHour: counts.lastHour,
      lastSentAt: counts.lastSentAt,
    });
    if (wait.waitSeconds > 0) {
      return {
        threads: [],
        waitSeconds: wait.waitSeconds,
        waitReason: wait.reason,
        sendable: false,
      };
    }
    const stale = new Date(now.getTime() - CLAIM_TIMEOUT_MS);
    // A phone that vanished mid-send gives the thread back (and its attempt
    // stays counted, so it is not retried for ever).
    await this.prisma.whatsAppThread.updateMany({
      where: { runId: run.id, status: 'SENDING', claimedAt: { lt: stale } },
      data: {
        status: 'FAILED',
        nextAt: new Date(now.getTime() + RETRY_DELAY_MS),
        notes: 'the phone never reported back',
        leaseToken: null,
      },
    });
    const due = await this.prisma.whatsAppThread.findMany({
      where: {
        runId: run.id,
        OR: [
          { status: 'PENDING' },
          { status: 'SENT', step: { lt: WHATSAPP_SEQUENCE_LENGTH }, nextAt: { lte: now } },
          // Held means the phone could not finish it (locked, paused, an
          // unreadable screen): worth another try whenever it comes round,
          // without spending one of the three attempts a real failure gets.
          { status: 'HELD', nextAt: { lte: now } },
          { status: 'FAILED', attempts: { lt: MAX_ATTEMPTS }, nextAt: { lte: now } },
        ],
      },
      orderBy: [{ rowIndex: 'asc' }, { createdAt: 'asc' }],
      take: Math.min(Math.max(max, 1), MAX_CLAIM),
    });
    if (due.length === 0) {
      const open = await this.prisma.whatsAppThread.count({
        where: { runId: run.id, ...openThreadWhere() },
      });
      if (open === 0) {
        await this.prisma.whatsAppRun.update({
          where: { id: run.id },
          data: { status: 'DONE', finishedAt: new Date() },
        });
      }
      return {
        threads: [],
        waitSeconds: 300,
        waitReason: open === 0 ? 'the run is finished' : 'nothing is due yet',
        sendable: false,
      };
    }
    const leaseToken = randomUUID();
    const claimedAt = new Date();
    const claims: WhatsAppClaimDto[] = [];
    for (const thread of due) {
      // A later DM may need a fact this row lacks (no rating, no programme): its
      // optional lines are dropped, and a DM that has nothing left is skipped
      // rather than sent half-written. The next one that still reads is sent.
      let step = thread.step;
      let body: string | null = null;
      while (step < WHATSAPP_SEQUENCE_LENGTH) {
        step += 1;
        body = this.bodyFor(thread as ThreadRow, step);
        if (body) break;
      }
      if (!body) {
        await this.prisma.whatsAppThread.update({
          where: { id: thread.id },
          data: {
            status: 'FAILED',
            notes: `no DM of ${thread.sequenceKey} can be written for this row (missing facts)`,
            nextAt: null,
          },
        });
        continue;
      }
      await this.prisma.whatsAppThread.update({
        where: { id: thread.id },
        data: {
          status: 'SENDING',
          claimedAt,
          leaseToken,
          attempts: { increment: 1 },
          nextAt: null,
          // Kept so the result records exactly what the phone was given.
          message: body,
        },
      });
      claims.push({
        id: thread.id,
        leaseToken,
        numberE164: thread.numberE164,
        link: thread.link,
        body,
        step,
        school: thread.school,
        tag: thread.tag as CallStatusTag,
      });
    }
    if (claims.length === 0) {
      return { threads: [], waitSeconds: 300, waitReason: 'nothing sendable', sendable: false };
    }
    this.logger.log(
      `WhatsApp claim: ${claims.length} DM(s) for "${run.sheetTitle}" (${counts.sent}/${run.dailyLimit} today).`,
    );
    return { threads: claims, waitSeconds: 0, waitReason: null, sendable: true };
  }

  /** The body of `step` for a thread, from its snapshot of the row's facts. */
  private bodyFor(thread: ThreadRow, step: number): string | null {
    if (step > WHATSAPP_SEQUENCE_LENGTH) return null;
    const dm = loadWhatsAppSequence(thread.sequenceKey)[step - 1];
    if (!dm) return null;
    const region: Region = thread.numberE164.startsWith('+44') ? 'UK' : 'US';
    const body = renderWhatsAppDm(dm, thread.vars as WhatsAppVars, region);
    return body ? body.slice(0, WHATSAPP_MAX_CHARS) : null;
  }

  async results(results: WhatsAppResultDto[]): Promise<{ saved: number }> {
    await this.heartbeat();
    let saved = 0;
    const runs = new Set<string>();
    for (const result of results) {
      const thread = await this.prisma.whatsAppThread.findFirst({
        where: { id: result.id, status: 'SENDING', leaseToken: result.leaseToken },
        include: { run: true },
      });
      if (!thread) continue;
      const now = new Date();
      const status = result.status;
      // SENT_UNVERIFIED moves the step (the DM was handed to WhatsApp) but
      // stops the sequence: continuing would talk over a chat nobody can read.
      const sent = status === 'SENT' || status === 'SENT_UNVERIFIED';
      const step = sent ? Math.min(thread.step + 1, WHATSAPP_SEQUENCE_LENGTH) : thread.step;
      const body = thread.message ?? '';
      const nextAt =
        status === 'SENT' && step < WHATSAPP_SEQUENCE_LENGTH ? nextStepAt(now, step) : null;
      // Held: the phone needs a look, so it comes round again in an hour and
      // never spends an attempt. Failed: three tries, then it is closed.
      const held = status === 'HELD';
      const retry = (held || status === 'FAILED') && thread.attempts < MAX_ATTEMPTS;
      await this.prisma.whatsAppThread.update({
        where: { id: thread.id },
        data: {
          status,
          step,
          notes: result.note?.slice(0, 1000) ?? null,
          via: result.via?.slice(0, 40) ?? null,
          sentAt: sent ? now : thread.sentAt,
          nextAt: sent ? nextAt : held || retry ? new Date(now.getTime() + RETRY_DELAY_MS) : null,
          leaseToken: null,
        },
      });
      if (sent) {
        await this.prisma.whatsAppSend.create({
          data: {
            threadId: thread.id,
            userId: thread.run.userId,
            step,
            body: body.slice(0, 2000),
            status,
            sentAt: now,
          },
        });
      }
      runs.add(thread.runId);
      saved++;
      const dto = toThreadDto({
        ...thread,
        status,
        step,
        notes: result.note ?? null,
        via: result.via ?? null,
        sentAt: sent ? now : thread.sentAt,
        nextAt: sent ? nextAt : null,
      } as ThreadRow);
      if (
        sent ||
        status === 'FAILED' ||
        status === 'REPLIED' ||
        status === 'NOT_ON_WHATSAPP' ||
        status === 'INVALID_NUMBER'
      ) {
        this.realtime.whatsAppProgress(thread.run.userId, {
          spreadsheetId: thread.run.spreadsheetId,
          sheetTitle: thread.run.sheetTitle,
          thread: dto,
          summary: summaryFor(status, dto.step, dto.school),
        });
      }
      this.logger.log(
        `WhatsApp ${status} to ${thread.numberE164} (${thread.school}) step ${step}` +
          (result.via ? ` via ${result.via}` : '') +
          (result.note ? `: ${result.note}` : ''),
      );
    }
    for (const runId of runs) await this.finishIfDone(runId);
    return { saved };
  }

  private async finishIfDone(runId: string): Promise<void> {
    const open = await this.prisma.whatsAppThread.count({
      where: { runId, ...openThreadWhere() },
    });
    if (open === 0) {
      await this.prisma.whatsAppRun.updateMany({
        where: { id: runId, status: 'RUNNING' },
        data: { status: 'DONE', finishedAt: new Date() },
      });
    }
  }

  /** Today's verified DMs and the last hour's, for the limits. */
  private async dayCounts(
    userId: string,
    timeZone: string,
  ): Promise<{ sent: number; lastHour: number; lastSentAt: Date | null }> {
    const now = new Date();
    const dayStart = startOfLocalDay(now, timeZone);
    const [sent, lastHour, last] = await Promise.all([
      this.prisma.whatsAppSend.count({ where: { userId, sentAt: { gte: dayStart } } }),
      this.prisma.whatsAppSend.count({
        where: { userId, sentAt: { gte: new Date(now.getTime() - 3600_000) } },
      }),
      this.prisma.whatsAppSend.findFirst({
        where: { userId },
        orderBy: { sentAt: 'desc' },
        select: { sentAt: true },
      }),
    ]);
    return { sent, lastHour, lastSentAt: last?.sentAt ?? null };
  }
}

// ── helpers ─────────────────────────────────────────────────────────────────

/** Threads that still want work: queued, mid-send, a later step due, or to retry. */
function openThreadWhere(): Prisma.WhatsAppThreadWhereInput {
  return {
    OR: [
      { status: { in: ['PENDING', 'SENDING', 'FAILED'] } },
      { status: 'SENT', step: { lt: WHATSAPP_SEQUENCE_LENGTH } },
    ],
  };
}

function toSettings(row: {
  dailyLimit: number;
  hourlyLimit: number;
  gapSeconds: number;
  windowStart: number;
  windowEnd: number;
  timeZone: string;
  paused: boolean;
}): WhatsAppSettingsDto {
  return {
    dailyLimit: row.dailyLimit,
    hourlyLimit: row.hourlyLimit,
    gapSeconds: row.gapSeconds,
    windowStart: row.windowStart,
    windowEnd: row.windowEnd,
    timeZone: row.timeZone,
    paused: row.paused,
  };
}

function clamp(value: unknown, min: number, max: number, fallback: number): number {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.round(number)));
}

export function mergeSettings(
  current: WhatsAppSettingsDto,
  patch: Partial<WhatsAppSettingsDto>,
): WhatsAppSettingsDto {
  return {
    dailyLimit: clamp(
      patch.dailyLimit,
      WHATSAPP_LIMITS.daily.min,
      WHATSAPP_LIMITS.daily.max,
      current.dailyLimit,
    ),
    hourlyLimit: clamp(
      patch.hourlyLimit,
      WHATSAPP_LIMITS.hourly.min,
      WHATSAPP_LIMITS.hourly.max,
      current.hourlyLimit,
    ),
    gapSeconds: clamp(
      patch.gapSeconds,
      WHATSAPP_LIMITS.gap.min,
      WHATSAPP_LIMITS.gap.max,
      current.gapSeconds,
    ),
    windowStart: clamp(
      patch.windowStart,
      WHATSAPP_LIMITS.hour.min,
      WHATSAPP_LIMITS.hour.max,
      current.windowStart,
    ),
    windowEnd: clamp(
      patch.windowEnd,
      WHATSAPP_LIMITS.hour.min,
      WHATSAPP_LIMITS.hour.max,
      current.windowEnd,
    ),
    timeZone:
      typeof patch.timeZone === 'string' && patch.timeZone.trim()
        ? patch.timeZone.trim()
        : current.timeZone,
    paused: typeof patch.paused === 'boolean' ? patch.paused : current.paused,
  };
}

/**
 * What the run started with, kept as a record on the run row. The live pacing
 * reads the user's current settings, so editing the limits in the dashboard
 * changes what a running run does.
 */
export function snapshot(settings: WhatsAppSettingsDto) {
  return {
    dailyLimit: settings.dailyLimit,
    hourlyLimit: settings.hourlyLimit,
    gapSeconds: settings.gapSeconds,
    windowStart: settings.windowStart,
    windowEnd: settings.windowEnd,
    timeZone: settings.timeZone,
  };
}

function emptyTotals(): WhatsAppTotalsDto {
  return {
    threads: 0,
    rows: 0,
    queued: 0,
    sent: 0,
    replied: 0,
    notOnWhatsApp: 0,
    invalidNumber: 0,
    held: 0,
    failed: 0,
    finished: 0,
  };
}

function asTags(value: unknown): CallStatusTag[] {
  return Array.isArray(value)
    ? (value.filter((t) => typeof t === 'string') as CallStatusTag[])
    : [];
}

/** When step `step` was just sent, when the next one is due. */
export function nextStepAt(now: Date, step: number): Date {
  const hours = WHATSAPP_STEP_HOURS[step] ?? WHATSAPP_STEP_HOURS[WHATSAPP_STEP_HOURS.length - 1]!;
  return new Date(
    Math.max(now.getTime() + hours * 3600_000, now.getTime() + WHATSAPP_MIN_STEP_GAP_MS),
  );
}

function nextStepAtList(threads: WhatsAppThreadDto[], step: number): string | null {
  const due = threads
    .filter((t) => t.step === step && t.nextAt)
    .map((t) => t.nextAt as string)
    .sort();
  return due[0] ?? null;
}

export function toThreadDto(thread: ThreadRow): WhatsAppThreadDto {
  return {
    id: thread.id,
    school: thread.school,
    row: thread.rowIndex,
    numberE164: thread.numberE164,
    link: thread.link,
    linkProblem: whatsappLinkProblem(thread.link),
    kind: thread.kind === 'more' ? 'more' : 'primary',
    tag: thread.tag as CallStatusTag,
    step: thread.step,
    status: thread.status as WhatsAppThreadStatus,
    note: thread.notes,
    sentAt: thread.sentAt?.toISOString() ?? null,
    nextAt: thread.nextAt?.toISOString() ?? null,
    via: thread.via,
    attempts: thread.attempts,
  };
}

export function summaryFor(status: string, step: number, school: string): string {
  if (status === 'SENT') return `DM ${step} sent to ${school}`;
  if (status === 'SENT_UNVERIFIED') return `Send tapped for ${school}, not seen afterwards`;
  if (status === 'REPLIED') return `${school} replied`;
  if (status === 'NOT_ON_WHATSAPP') return `${school} is not on WhatsApp`;
  if (status === 'INVALID_NUMBER') return 'WhatsApp says the number is invalid';
  if (status === 'HELD') return `${school} needs a look on the phone`;
  return `${school}: ${status.toLowerCase()}`;
}

function sampleVars(): WhatsAppVars {
  return {
    greeting: 'Hey,',
    school_name: 'Sample Martial Arts',
    rating: '4.8',
    review_count: '127',
    category: 'karate school',
    street: 'Main St',
    city: 'Austin',
    state: 'Texas',
    called_number: '(512) 555-0100',
    my_number: '(667) 220-6726',
    call_time: '5:40pm on a Tuesday',
    call_note: '',
    programme: 'kids karate',
    demo_number: '(667) 220-6726',
    open_hours: 'Mon thru Thu 4 to 9pm',
    hours_source: 'your google listing',
    closed_times: 'after 9pm and all day sunday',
    opens_at: '4pm',
  };
}
