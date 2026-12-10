/**
 * GmailService
 *
 * Sends the follow-up emails from the Google account the push belongs to (the
 * same grant as Sheets, with the gmail.send scope): the martial-arts account for
 * everything, the job portal's account for job applications. The text comes from
 * the follow-up sequences (follow-up-renderer.service.ts).
 *
 * A school can have several addresses. They get ONE message: the first (best)
 * address in To, the others in Bcc, so nobody sees who else got it and a copy
 * forwarded between a school's own inboxes is still one Message-ID. Before a
 * send:
 *   - addresses that hard-bounced earlier (EmailSuppressionService) are dropped;
 *     with none left the send fails with NoDeliverableRecipientError;
 *   - the rolling 24-hour recipient budget is checked (Google caps a day's
 *     recipients: 500 for @gmail.com, 2,000 for Workspace); a send that would go
 *     over it fails with GmailBudgetError, which says when to try again.
 * Every message sent is logged (email_send_logs); that log is the budget.
 */

import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { SheetsPortal } from '@pstn-twilio/shared';

import { PrismaService } from '../prisma/prisma.service';

import { EmailSuppressionService } from './email-suppression.service';
import { GMAIL_READ_SCOPE, SheetsService } from './sheets.service';
import { extractEmails, withoutAddresses } from './sheets.util';

const DAY_MS = 24 * 60 * 60_000;
// Google: 500 recipients a day for a consumer account, 2,000 for Workspace.
// Kept under both, so a reply or two sent by hand never tips the account over.
export const CONSUMER_DAILY_RECIPIENTS = 450;
export const WORKSPACE_DAILY_RECIPIENTS = 1800;
// After Google itself says "limit exceeded", nothing is sent for this long.
const QUOTA_PAUSE_MS = 60 * 60_000;

export type SendSource = 'follow-up' | 'meta-ad';

/** Which sequence a send belongs to, and the Google account that sends it. */
export interface SendLog {
  source: SendSource;
  refId?: string;
  step?: number;
  /**
   * The account the message goes out from: the one whose push or outreach row
   * this is. Job applications use the job portal's account, everything else the
   * martial-arts one.
   */
  portal?: SheetsPortal;
}

/** The day's recipient budget can't take this message yet. Not a failure: try again at `retryAt`. */
export class GmailBudgetError extends Error {
  constructor(
    message: string,
    readonly retryAt: Date,
  ) {
    super(message);
    this.name = 'GmailBudgetError';
  }
}

/** Every address of the message hard-bounced before. */
export class NoDeliverableRecipientError extends Error {
  constructor(readonly bounced: string[]) {
    super(`Every address bounced before: ${bounced.join(', ')}`);
    this.name = 'NoDeliverableRecipientError';
  }
}

@Injectable()
export class GmailService {
  private readonly logger = new Logger(GmailService.name);
  /** Google said "limit exceeded": no sends for that account until then. */
  private readonly pausedUntil = new Map<string, number>();

  constructor(
    private readonly sheets: SheetsService,
    @Optional() private readonly prisma?: PrismaService,
    @Optional() private readonly suppressions?: EmailSuppressionService,
    @Optional() private readonly config?: ConfigService,
  ) {}

  /**
   * Returns Gmail's message id. `to` may list several addresses: "a@x.com, b@y.com";
   * the first goes in To, the rest in Bcc. `log` names the sequence and step
   * the message belongs to, for the send log — and the account that sends it.
   */
  async send(
    userId: string,
    to: string,
    subject: string,
    body: string,
    log?: SendLog,
    attachment?: MailAttachment,
  ): Promise<string> {
    const portal = log?.portal ?? 'default';
    // Validates the list (one address per part, nothing else in the header).
    encodeMessage(to, subject, body, attachment);
    const all = extractEmails(to);
    const bounced = await this.bouncedOf(userId, all);
    const recipients = withoutAddresses(all, bounced);
    if (recipients.length === 0) throw new NoDeliverableRecipientError(bounced);
    if (bounced.length) {
      this.logger.log(`Not sending to ${bounced.join(', ')}: bounced before.`);
    }
    await this.checkBudget(userId, portal, recipients.length);

    const token = await this.sheets.getAccessToken(userId, portal);
    const res = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        raw: encodeMessage(recipients.join(', '), subject, body, attachment),
      }),
    });
    const json = (await res.json().catch(() => ({}))) as {
      id?: string;
      error?: { message?: string; errors?: { reason?: string }[] };
    };
    if (!res.ok) {
      const message = json.error?.message ?? `HTTP ${res.status}`;
      if (isQuotaError(res.status, message, json.error?.errors)) {
        const retryAt = new Date(retryAfterFrom(message) ?? Date.now() + QUOTA_PAUSE_MS);
        this.pausedUntil.set(`${userId}|${portal}`, retryAt.getTime());
        throw new GmailBudgetError(`Gmail's sending limit was reached: ${message}`, retryAt);
      }
      throw new Error(`Gmail send failed: ${message}`);
    }
    await this.recordSend(userId, recipients, json.id ?? null, log);
    return json.id ?? '';
  }

  /**
   * Whether any of `addresses` ("a@x.com, b@y.com") has written to the inbox
   * since `since`. Null when the connection can't read mail (connected before
   * reply checks existed).
   */
  async hasReplyFrom(
    userId: string,
    addresses: string,
    since: Date,
    portal: SheetsPortal = 'default',
  ): Promise<boolean | null> {
    const from = extractEmails(addresses);
    if (from.length === 0) return false;
    if (!(await this.sheets.hasScope(userId, GMAIL_READ_SCOPE, portal))) return null;
    const token = await this.sheets.getAccessToken(userId, portal);
    // {a b} is Gmail search's "either of these".
    const senders =
      from.length === 1 ? `from:${from[0]}` : `{${from.map((a) => `from:${a}`).join(' ')}}`;
    const q = `${senders} after:${Math.floor(since.getTime() / 1000)}`;
    const res = await fetch(
      `https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=1&q=${encodeURIComponent(q)}`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
    const json = (await res.json().catch(() => ({}))) as {
      messages?: unknown[];
      error?: { message?: string };
    };
    if (!res.ok) throw new Error(`Gmail search failed: ${json.error?.message ?? res.status}`);
    return (json.messages?.length ?? 0) > 0;
  }

  // ── Recipient budget ──────────────────────────────────────────────────────

  /**
   * Recipients a day: GMAIL_DAILY_RECIPIENT_LIMIT, else by the sending account's
   * type. Both accounts send, so the limit is the one of the account that sends.
   */
  async dailyLimit(userId: string, portal: SheetsPortal = 'default'): Promise<number> {
    const configured = Number(this.config?.get<string>('GMAIL_DAILY_RECIPIENT_LIMIT'));
    if (Number.isFinite(configured) && configured > 0) return Math.floor(configured);
    const conn = await this.prisma?.googleSheetsConnection
      .findUnique({ where: { userId_portal: { userId, portal } }, select: { googleEmail: true } })
      .catch(() => null);
    return isConsumerGmail(conn?.googleEmail)
      ? CONSUMER_DAILY_RECIPIENTS
      : WORKSPACE_DAILY_RECIPIENTS;
  }

  /**
   * Recipients sent in the last 24 hours, the limit, and the sends that make it
   * up. The log counts both accounts, which is the safe direction: an account is
   * never pushed past its own limit because the other one had room.
   */
  async budget(
    userId: string,
    now = new Date(),
    portal: SheetsPortal = 'default',
  ): Promise<{ used: number; limit: number; sends: { sentAt: Date; recipients: number }[] }> {
    const limit = await this.dailyLimit(userId, portal);
    if (!this.prisma?.emailSendLog) return { used: 0, limit, sends: [] };
    const sends = await this.prisma.emailSendLog.findMany({
      where: { userId, sentAt: { gt: new Date(now.getTime() - DAY_MS) } },
      orderBy: { sentAt: 'asc' },
      select: { sentAt: true, recipients: true },
    });
    return { used: sends.reduce((n, s) => n + s.recipients, 0), limit, sends };
  }

  private async checkBudget(
    userId: string,
    portal: SheetsPortal,
    needed: number,
    now = new Date(),
  ): Promise<void> {
    const paused = this.pausedUntil.get(`${userId}|${portal}`);
    if (paused && paused > now.getTime()) {
      throw new GmailBudgetError("Gmail's sending limit was reached; waiting.", new Date(paused));
    }
    let state: Awaited<ReturnType<GmailService['budget']>>;
    try {
      state = await this.budget(userId, now, portal);
    } catch (err) {
      // The log is unreadable: sending blind could cross Google's limit, and
      // that locks the account for a day. Wait a little instead.
      this.logger.warn(`Recipient budget unavailable: ${(err as Error).message}`);
      throw new GmailBudgetError(
        'The recipient budget could not be read.',
        new Date(now.getTime() + 15 * 60_000),
      );
    }
    if (needed > state.limit) {
      throw new Error(`One message to ${needed} addresses is over the ${state.limit}-a-day limit.`);
    }
    if (state.used + needed <= state.limit) return;
    // When enough of today's recipients are more than 24 hours old.
    let freed = 0;
    let retryAt = now.getTime() + 60 * 60_000;
    for (const send of state.sends) {
      freed += send.recipients;
      if (state.used - freed + needed <= state.limit) {
        retryAt = send.sentAt.getTime() + DAY_MS + 60_000;
        break;
      }
    }
    throw new GmailBudgetError(
      `Today's ${state.limit}-recipient Gmail budget is used up (${state.used} sent in 24 h).`,
      new Date(retryAt),
    );
  }

  private async recordSend(
    userId: string,
    recipients: string[],
    gmailMessageId: string | null,
    log?: SendLog,
  ): Promise<void> {
    if (!this.prisma?.emailSendLog) return;
    try {
      await this.prisma.emailSendLog.create({
        data: {
          userId,
          source: log?.source ?? 'follow-up',
          refId: log?.refId ?? null,
          step: log?.step ?? null,
          toAddress: recipients[0]!,
          bcc: recipients.length > 1 ? recipients.slice(1).join(', ') : null,
          recipients: recipients.length,
          gmailMessageId,
        },
      });
    } catch (err) {
      // The email went out; only the budget's count is short by one message.
      this.logger.warn(`Could not log a sent email: ${(err as Error).message}`);
    }
  }

  private async bouncedOf(userId: string, addresses: string[]): Promise<string[]> {
    if (!this.suppressions) return [];
    try {
      const gone = await this.suppressions.suppressed(userId);
      return addresses.filter((a) => gone.has(a.toLowerCase()));
    } catch (err) {
      this.logger.warn(`Bounce list unavailable: ${(err as Error).message}`);
      return [];
    }
  }
}

/** @gmail.com / @googlemail.com: the consumer sending limit applies. */
export function isConsumerGmail(email: string | null | undefined): boolean {
  return /@(gmail|googlemail)\.com$/i.test(email?.trim() ?? '');
}

function isQuotaError(status: number, message: string, errors?: { reason?: string }[]): boolean {
  if (status === 429) return true;
  if (errors?.some((e) => /limit|quota/i.test(e.reason ?? ''))) return true;
  return /limit exceeded|sending limit|quota/i.test(message);
}

/** "… Retry after 2026-12-09T18:00:00.000Z" in Google's rate-limit message. */
function retryAfterFrom(message: string): number | null {
  const at = /retry after (\S+)/i.exec(message)?.[1];
  const time = at ? Date.parse(at) : NaN;
  return Number.isFinite(time) && time > Date.now() ? time : null;
}

// RFC 2822 message, base64url as the Gmail API wants it. The subject is
// RFC 2047-encoded so dashes and accents survive.
// `to` is one address or several, comma-separated; each part must be exactly
// one address, so nothing else can ride along in the header. The first is the
// To address and the rest go as Bcc (Gmail delivers to them and removes the
// header from what they receive).
//
// With an attachment the message becomes multipart/mixed: the text as the first
// part, the file as the second, both base64. Without one the shape is exactly
// what it always was, because every existing sequence sends that.
export function encodeMessage(
  to: string,
  subject: string,
  body: string,
  attachment?: MailAttachment,
): string {
  if (/[\r\n]/.test(to)) throw new Error('Invalid recipient.');
  const parts = to
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
  const recipients = extractEmails(to);
  if (
    recipients.length === 0 ||
    parts.length !== recipients.length ||
    parts.some((part, i) => part.toLowerCase() !== recipients[i]!.toLowerCase())
  ) {
    throw new Error('Invalid recipient.');
  }
  const headers = [
    `To: ${recipients[0]}`,
    ...(recipients.length > 1 ? [`Bcc: ${recipients.slice(1).join(', ')}`] : []),
    `Subject: =?UTF-8?B?${Buffer.from(subject, 'utf8').toString('base64')}?=`,
    'MIME-Version: 1.0',
  ];
  const message = attachment
    ? [...headers, ...multipart(attachment, body)]
    : [
        ...headers,
        'Content-Type: text/plain; charset=utf-8',
        'Content-Transfer-Encoding: base64',
        '',
        Buffer.from(body, 'utf8').toString('base64'),
      ];
  return Buffer.from(message.join('\r\n')).toString('base64url');
}

/** The file a job-application email carries: the PDF of the operator's CV. */
export interface MailAttachment {
  filename: string;
  mimeType: string;
  content: Buffer;
}

const BOUNDARY = 'bestsoftphone-mixed-part';

/** The headers and both body parts of a multipart/mixed message. */
function multipart(attachment: MailAttachment, body: string): string[] {
  const name = attachment.filename.replace(/["\r\n]/g, '');
  // RFC 5987 so an umlaut in the name survives; the plain name is the fallback.
  const encoded = encodeURIComponent(attachment.filename);
  const ascii = name.replace(/[^\x20-\x7e]/g, '_');
  return [
    `Content-Type: multipart/mixed; boundary="${BOUNDARY}"`,
    '',
    `--${BOUNDARY}`,
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    '',
    wrap76(Buffer.from(body, 'utf8').toString('base64')),
    `--${BOUNDARY}`,
    `Content-Type: ${attachment.mimeType}; name="${ascii}"`,
    'Content-Transfer-Encoding: base64',
    `Content-Disposition: attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`,
    '',
    wrap76(attachment.content.toString('base64')),
    `--${BOUNDARY}--`,
  ];
}

/** RFC 2045 asks for at most 76 characters per base64 line. */
function wrap76(base64: string): string {
  return base64.replace(/(.{76})/g, '$1\r\n');
}
