/**
 * Sends the follow-up sequences: 6 emails per push, on the days in
 * SEQUENCE_DAYS after the call.
 *
 * The schedule lives in sheets_push_logs (emailStatus PENDING, emailDueAt and
 * sequenceStep), so it survives restarts and deploys. A sweep every few
 * minutes claims due rows one at a time (PENDING → SENDING) and sends the
 * next email; the claim is a conditional update, so two machines never send
 * the same email. After email 6 the row is SENT.
 */

import { Injectable, Logger, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common';

import { backgroundJobsOff } from '../common/background-jobs';
import { PrismaService } from '../prisma/prisma.service';

import { CvService } from './cv.service';
import { FollowUpRenderer } from './follow-up-renderer.service';
import { isJobSequence, sequenceDueAt, sequenceLength } from './follow-up-sequences';
import { GmailBudgetError, GmailService, NoDeliverableRecipientError } from './gmail.service';
import { SheetsService } from './sheets.service';
import {
  extractEmails,
  joinRecipients,
  mergeRecipients,
  nationalDigits,
  sharesRecipient,
} from './sheets.util';
import { POST_HOLD_STEP_MS } from './social-post';

/** The finder row researched for this push's lead: same tab, same number (and name, when known). */
function sameLead(
  input: unknown,
  log: { destinationE164: string; schoolName: string | null },
): boolean {
  const { phone, title } = (input ?? {}) as { phone?: string; title?: string };
  return (
    nationalDigits(phone ?? '') === nationalDigits(log.destinationE164) &&
    (!log.schoolName || title?.toLowerCase().trim() === log.schoolName.toLowerCase().trim())
  );
}

type FinderLeadRow = {
  input: unknown;
  status: string;
  email: string | null;
  contactFormUrl: string | null;
  researchComplete: boolean;
};

const SWEEP_MS = 5 * 60_000;
const MAX_ATTEMPTS = 4;
const RETRY_DELAY_MS = 30 * 60_000;
// A row stuck in SENDING means the process died mid-send. The email may have
// gone out, so it is marked failed rather than retried (no double emails).
const STUCK_SENDING_MS = 15 * 60_000;

@Injectable()
export class SheetsFollowUpService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(SheetsFollowUpService.name);
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  /**
   * The email finder's rows per tab, read once per sweep. Each push used to read
   * every finder row of its tab (thousands on a big state) for every email.
   */
  private finderRows = new Map<string, Promise<FinderLeadRow[]>>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly gmail: GmailService,
    private readonly renderer: FollowUpRenderer,
    private readonly sheets: SheetsService,
    @Optional() private readonly cv?: CvService,
  ) {}

  onModuleInit(): void {
    if (backgroundJobsOff('Follow-up email sweep')) return;
    this.timer = setInterval(() => void this.sweep(), SWEEP_MS);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  async sweep(now = new Date()): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.finderRows = new Map();
    try {
      await this.resolveResearch();
      await this.prisma.sheetsPushLog.updateMany({
        where: {
          emailStatus: 'SENDING',
          updatedAt: { lt: new Date(now.getTime() - STUCK_SENDING_MS) },
        },
        data: {
          emailStatus: 'FAILED',
          emailError: 'Interrupted while sending; check the Gmail Sent folder before resending.',
        },
      });

      const due = await this.prisma.sheetsPushLog.findMany({
        where: { emailStatus: 'PENDING', emailTo: { not: null }, emailDueAt: { lte: now } },
        orderBy: { emailDueAt: 'asc' },
        take: 20,
        include: { connection: { select: { userId: true } } },
      });
      for (const log of due) await this.send(log, now);
    } catch (err) {
      this.logger.error(`Follow-up sweep failed: ${(err as Error).message}`);
    } finally {
      this.running = false;
      this.finderRows = new Map();
    }
  }

  /** Every finder row of one tab (any mode), read once per sweep. */
  private tabFinderRows(userId: string, spreadsheetId: string, sheetTitle: string) {
    const key = JSON.stringify([userId, spreadsheetId, sheetTitle]);
    let rows = this.finderRows.get(key);
    if (!rows) {
      rows = this.prisma.emailFinderRow
        .findMany({
          where: { job: { userId, spreadsheetId, sheetTitle } },
          select: {
            input: true,
            status: true,
            email: true,
            contactFormUrl: true,
            researchComplete: true,
          },
        })
        .then((r) => r ?? []);
      // A failed read is not kept: the next push of the tab asks again.
      rows.catch(() => this.finderRows.delete(key));
      this.finderRows.set(key, rows);
    }
    return rows;
  }

  private async resolveResearch(): Promise<void> {
    const waiting = await this.prisma.sheetsPushLog.findMany({
      where: { emailStatus: 'WAITING_RESEARCH' },
      take: 100,
      orderBy: { createdAt: 'asc' },
      include: { connection: { select: { userId: true } } },
    });
    for (const log of waiting) {
      const rows = await this.tabFinderRows(
        log.connection.userId,
        log.spreadsheetId,
        log.sheetTitle,
      );
      const matches = rows.filter((r) => sameLead(r.input, log));
      // Every address any matching row found, so the follow-up goes to all of them.
      const recipients = matches
        .filter((r) => r.status === 'FOUND')
        .reduce<string[]>((all, r) => mergeRecipients(all, extractEmails(r.email)), []);
      const found = recipients.length
        ? { email: joinRecipients(recipients), contactFormUrl: null }
        : matches.find(
            (r) => r.researchComplete && r.status === 'CONTACT_FORM' && r.contactFormUrl,
          );
      if (!found) {
        if (matches.length && matches.every((r) => ['NOT_FOUND', 'FAILED'].includes(r.status))) {
          await this.prisma.sheetsPushLog.updateMany({
            where: { id: log.id, emailStatus: 'WAITING_RESEARCH' },
            data: {
              emailStatus: 'NONE',
              emailError: 'Research finished without a usable contact.',
            },
          });
        }
        continue;
      }
      // Any address shared with a recent follow-up means this school is already being emailed.
      const earlier = await this.prisma.sheetsPushLog.findMany({
        where: {
          connectionId: log.connectionId,
          id: { not: log.id },
          emailStatus: { in: ['PENDING', 'SENDING', 'SENT', 'FORM_PREPARING', 'FORM_SENDING'] },
          createdAt: { gte: new Date(Date.now() - 30 * 86400_000) },
          ...(recipients.length
            ? {
                OR: recipients.map((address) => ({
                  emailTo: { contains: address, mode: 'insensitive' as const },
                })),
              }
            : { contactFormUrl: found.contactFormUrl }),
        },
        select: { id: true, emailTo: true },
        take: 20,
      });
      const recent = recipients.length
        ? earlier.find((e) => sharesRecipient(e.emailTo, recipients))
        : earlier[0];
      await this.prisma.sheetsPushLog.updateMany({
        where: { id: log.id, emailStatus: 'WAITING_RESEARCH' },
        data: recent
          ? { emailStatus: 'NONE', emailError: 'A recent follow-up already targets this contact.' }
          : {
              emailStatus: 'PENDING',
              emailTo: found.email,
              contactFormUrl: found.email ? null : found.contactFormUrl,
            },
      });
    }
  }

  private async send(
    log: Awaited<ReturnType<PrismaService['sheetsPushLog']['findMany']>>[number] & {
      connection: { userId: string };
    },
    now: Date,
  ): Promise<void> {
    const claimed = await this.prisma.sheetsPushLog.updateMany({
      where: { id: log.id, emailStatus: 'PENDING' },
      data: { emailStatus: 'SENDING', emailAttempts: { increment: 1 } },
    });
    if (claimed.count === 0 || !log.emailTo || !log.emailTemplate) return;
    // Narrowed once: `log` is reassigned below, which drops the narrowing.
    const template: string = log.emailTemplate;

    try {
      // Addresses the email finder has found for this school since the push
      // join the sequence from the next email on.
      const recipients = await this.currentRecipients(log);
      if (recipients !== log.emailTo) {
        await this.prisma.sheetsPushLog.update({
          where: { id: log.id },
          data: { emailTo: recipients },
        });
        this.logger.log(`Follow-up for push ${log.id} now goes to ${recipients}`);
        log = { ...log, emailTo: recipients };
      }
      // Once they've written back, the rest of the sequence would be noise.
      if (log.emailSentAt && (await this.replied(log))) {
        await this.prisma.sheetsPushLog.update({
          where: { id: log.id },
          data: { emailStatus: 'REPLIED', emailError: null },
        });
        this.logger.log(`Follow-up sequence for push ${log.id} stopped: ${log.emailTo} replied`);
        return;
      }
      const email = await this.renderer.render(log, log.connection.userId);
      if (!email) {
        // Nothing left that this lead has the data for.
        await this.prisma.sheetsPushLog.update({
          where: { id: log.id },
          data: log.emailSentAt
            ? { emailStatus: 'SENT', emailError: null }
            : {
                emailStatus: 'FAILED',
                emailError: 'No email in the sequence has the data it needs.',
              },
        });
        return;
      }
      if (email.postWaitUntil) {
        // The phone hasn't read the school's newest post yet, and every
        // sequence tells one: wait for it, a day at most (social-post.ts).
        await this.prisma.sheetsPushLog.update({
          where: { id: log.id },
          data: {
            emailStatus: 'PENDING',
            emailDueAt: new Date(
              Math.min(email.postWaitUntil.getTime(), now.getTime() + POST_HOLD_STEP_MS),
            ),
            emailAttempts: log.emailAttempts,
            emailError: "Waiting for the Galaxy to read the school's newest post.",
          },
        });
        return;
      }
      // One email for every address (the best in To, the rest in Bcc): they
      // One email for every address (the best in To, the rest in Bcc): they
      // all belong to the same school. A job application carries the CV as a
      // PDF in every one of its three emails. It also leaves from the account
      // that owns its workbook: a job application is aalkheder94@gmail.com's,
      // a martial-arts follow-up is ammar.webalchemist@gmail.com's.
      const cv =
        isJobSequence(template) && this.cv && log.schoolName
          ? await this.cv.pdfFor(log.connection.userId, log.schoolName)
          : null;
      const attachment = cv
        ? { filename: cv.filename, mimeType: 'application/pdf', content: cv.pdf }
        : undefined;
      const logArg = {
        source: 'follow-up' as const,
        refId: log.id,
        step: email.step,
        // The workbook decides the sender, not the connection row: an old push
        // whose workbook belongs to the martial-arts account keeps leaving from
        // that account after the job portal is connected beside it.
        portal: this.sheets.portalForSpreadsheet(log.connection.userId, log.spreadsheetId),
      };
      // Without a CV the call is exactly the five-argument one it always was.
      if (attachment) {
        await this.gmail.send(
          log.connection.userId,
          log.emailTo!,
          email.subject,
          email.body,
          logArg,
          attachment,
        );
      } else {
        await this.gmail.send(
          log.connection.userId,
          log.emailTo!,
          email.subject,
          email.body,
          logArg,
        );
      }
      const sentAt = new Date();
      const next = email.step + 1;
      await this.prisma.sheetsPushLog.update({
        where: { id: log.id },
        data:
          next <= sequenceLength(template)
            ? {
                emailStatus: 'PENDING',
                sequenceStep: next,
                emailDueAt: sequenceDueAt(log.callEndedAt, next, sentAt, template),
                emailSentAt: sentAt,
                emailAttempts: 0,
                emailError: null,
                ...(email.mentionsPost ? { socialPostStep: email.step } : {}),
              }
            : {
                emailStatus: 'SENT',
                sequenceStep: email.step,
                emailSentAt: sentAt,
                emailError: null,
                ...(email.mentionsPost ? { socialPostStep: email.step } : {}),
              },
      });
      this.logger.log(
        `Follow-up "${log.emailTemplate}" email ${email.step}/${sequenceLength(template)} (${email.region}) sent for push ${log.id}${email.mentionsPost ? " with the school's post" : ''}`,
      );
    } catch (err) {
      const message = (err as Error).message.slice(0, 500);
      if (err instanceof GmailBudgetError) {
        // Not a failure: the day's sending budget is spent. Same email, later,
        // and the claim's attempt is given back.
        await this.prisma.sheetsPushLog.update({
          where: { id: log.id },
          data: {
            emailStatus: 'PENDING',
            emailDueAt: err.retryAt,
            emailAttempts: log.emailAttempts,
            emailError: message,
          },
        });
        return;
      }
      if (err instanceof NoDeliverableRecipientError) {
        await this.prisma.sheetsPushLog.update({
          where: { id: log.id },
          data: { emailStatus: 'BOUNCED', emailError: message },
        });
        this.logger.log(`Follow-up sequence for push ${log.id} stopped: ${message}`);
        return;
      }
      const attempts = log.emailAttempts + 1;
      await this.prisma.sheetsPushLog.update({
        where: { id: log.id },
        data:
          attempts < MAX_ATTEMPTS
            ? {
                emailStatus: 'PENDING',
                emailDueAt: new Date(now.getTime() + RETRY_DELAY_MS * attempts),
                emailError: message,
              }
            : { emailStatus: 'FAILED', emailError: message },
      });
      this.logger.warn(
        `Follow-up email for push ${log.id} failed (attempt ${attempts}): ${message}`,
      );
    }
  }

  /**
   * The push's recipients plus every address a finished email-finder row has
   * for the same lead, as one "a@x.com, b@y.com" value (unchanged when nothing
   * new turned up, or when the finder can't be read).
   */
  private async currentRecipients(log: {
    emailTo: string | null;
    spreadsheetId: string;
    sheetTitle: string;
    destinationE164: string;
    schoolName: string | null;
    connection: { userId: string };
  }): Promise<string> {
    const current = log.emailTo ?? '';
    try {
      const rows = await this.tabFinderRows(
        log.connection.userId,
        log.spreadsheetId,
        log.sheetTitle,
      );
      // FOUND rows of any mode: the address hunt's, and Deepen's extra addresses.
      const found = rows
        .filter((r) => r.status === 'FOUND' && r.email && sameLead(r.input, log))
        .flatMap((r) => extractEmails(r.email));
      const merged = mergeRecipients(extractEmails(current), found);
      return merged.length > extractEmails(current).length ? joinRecipients(merged)! : current;
    } catch (err) {
      this.logger.warn(`Could not look up more addresses: ${(err as Error).message}`);
      return current;
    }
  }

  private async replied(log: {
    id: string;
    emailTo: string | null;
    callEndedAt: Date;
    spreadsheetId: string;
    connection: { userId: string };
  }): Promise<boolean> {
    if (!log.emailTo) return false;
    try {
      return (
        (await this.gmail.hasReplyFrom(
          log.connection.userId,
          log.emailTo,
          log.callEndedAt,
          this.sheets.portalForSpreadsheet(log.connection.userId, log.spreadsheetId),
        )) === true
      );
    } catch (err) {
      // A failed check shouldn't hold the sequence back.
      this.logger.warn(`Reply check for push ${log.id} failed: ${(err as Error).message}`);
      return false;
    }
  }
}
