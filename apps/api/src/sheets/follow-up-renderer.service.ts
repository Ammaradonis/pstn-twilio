/**
 * Renders the next email of a push's follow-up sequence, for the Gmail
 * sweep, the contact-form hand-off and the "copy message" button alike.
 */

import { Injectable, Logger } from '@nestjs/common';
import type { Prisma, SheetsPushLog } from '@prisma/client';

import { PrismaService } from '../prisma/prisma.service';

import {
  hasSequence,
  isJobSequence,
  loadSequence,
  renderSequenceEmail,
  sequenceLength,
  type Region,
} from './follow-up-sequences';
import { buildSequenceVars, regionFor, type RowData } from './follow-up-vars';
import { hoursCells } from './opening-hours';
import { SheetsConfig } from './sheets.config';
import { SheetsService } from './sheets.service';
import { cellHasPhone, nationalDigits } from './sheets.util';
import { withPostParagraph, type PostState } from './social-post';
import { SocialPostsService } from './social-posts.service';

export interface RenderedFollowUp {
  subject: string;
  body: string;
  // The email actually rendered: emails that need data this lead lacks are skipped.
  step: number;
  region: Region;
  /** The school's social post is told in this email: record the step once it is sent. */
  mentionsPost: boolean;
  /** The post is still queued for the phone: the sweep holds the email until then at most. */
  postWaitUntil: Date | null;
}

/**
 * How long an email may wait for the lead's social post before it leaves without
 * it, counted from the push.
 *
 * The post is meant to be told in one email of the sequence, not to gate the
 * sequence. The phone that reads the profiles works through a queue hours deep,
 * so a 24-hour hold (what this used to do) meant nothing left at all: on
 * 2026-12-10 every pending email in the system was frozen behind it, and the
 * three-email job application — which has to leave while the vacancy is open —
 * never sent one. Fifteen minutes still lets a post the phone has already read
 * make the first email; after that the email goes, and the post lands in the
 * next email of the sequence whenever it arrives.
 */
const POST_SEND_CAP_MS = 15 * 60_000;

@Injectable()
export class FollowUpRenderer {
  private readonly logger = new Logger(FollowUpRenderer.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly sheets: SheetsService,
    private readonly cfg: SheetsConfig,
    private readonly posts: SocialPostsService,
  ) {}

  /** Email `fromStep` of the sequence, or the next one this lead has data for; null when none is left. */
  async render(
    log: SheetsPushLog,
    userId: string,
    fromStep = log.sequenceStep,
  ): Promise<RenderedFollowUp | null> {
    const key = log.emailTemplate;
    if (!key || !hasSequence(key)) throw new Error(`No follow-up sequence for "${key ?? ''}".`);
    // Opening hours are found after many sequences start: take them from the sheet as it is now.
    const row = { ...(await this.rowFor(log, userId)), ...(await this.currentHours(log, userId)) };
    const region = regionFor(log, {
      usSheetId: this.cfg.conquestSheetId,
      ukSheetId: this.cfg.ukSheetId,
    });
    const vars = buildSequenceVars(row, log, region);
    const emails = loadSequence(key);
    // One email of every sequence tells one of the school's own posts (social-post.ts).
    const post = await this.postState(log, row);
    for (let step = Math.max(1, fromStep); step <= sequenceLength(key); step++) {
      const rendered = renderSequenceEmail(emails[step - 1]!, vars, region);
      if (rendered && post.kind === 'found') {
        const body = withPostParagraph(rendered.body, post.post.paragraph);
        return { ...rendered, body, step, region, mentionsPost: true, postWaitUntil: null };
      }
      if (rendered) {
        return {
          ...rendered,
          step,
          region,
          mentionsPost: false,
          postWaitUntil: this.holdFor(post, key, log),
        };
      }
      this.logger.warn(`Skipping email ${step} of "${key}" for push ${log.id}: missing lead data.`);
    }
    return null;
  }

  /**
   * Whether this email waits for the social post, and until when.
   *
   * A job application never waits: it is an application for a vacancy, and the
   * post belongs in email 2 or 3 whenever the phone gets to it. Any other
   * sequence waits no longer than POST_SEND_CAP_MS after the push.
   */
  private holdFor(post: PostState, key: string, log: SheetsPushLog): Date | null {
    if (post.kind !== 'waiting' || isJobSequence(key)) return null;
    const cap = (log.createdAt?.getTime() ?? Date.now()) + POST_SEND_CAP_MS;
    const until = Math.min(post.until.getTime(), cap);
    return until > Date.now() ? new Date(until) : null;
  }

  private async postState(log: SheetsPushLog, row: RowData): Promise<PostState> {
    if (log.socialPostStep !== null && log.socialPostStep !== undefined) return { kind: 'none' };
    try {
      return await this.posts.stateFor(row, log.schoolName, log.emailDueAt, new Date());
    } catch (err) {
      this.logger.warn(`Reading the post for push ${log.id} failed: ${(err as Error).message}`);
      return { kind: 'none' };
    }
  }

  /** The lead's opening-hours cells as U.S. Conquest has them now ({} when unknown). */
  private async currentHours(log: SheetsPushLog, userId: string): Promise<RowData> {
    if (log.spreadsheetId !== this.cfg.conquestSheetId) return {};
    const target = nationalDigits(log.destinationE164);
    if (!target) return {};
    try {
      const rows = await this.sheets.currentRows(userId, log.spreadsheetId, log.sheetTitle);
      const row = rows.find((r) =>
        cellHasPhone(r.phonenumber ?? r.phone ?? r.number ?? '', target),
      );
      return hoursCells(row);
    } catch (err) {
      this.logger.warn(
        `Reading current hours for push ${log.id} failed: ${(err as Error).message}`,
      );
      return {};
    }
  }

  // Pushes made before row snapshots existed read the row from the sheet once.
  private async rowFor(log: SheetsPushLog, userId: string): Promise<RowData> {
    if (log.rowData && typeof log.rowData === 'object') return log.rowData as RowData;
    const row = await this.sheets
      .readLeadRow(userId, log.spreadsheetId, log.sheetTitle, log.destinationE164)
      .catch((err: unknown) => {
        this.logger.warn(`Reading the row for push ${log.id} failed: ${(err as Error).message}`);
        return null;
      });
    if (!row) return {};
    await this.prisma.sheetsPushLog
      .update({ where: { id: log.id }, data: { rowData: row as Prisma.InputJsonValue } })
      .catch(() => undefined);
    return row;
  }
}
