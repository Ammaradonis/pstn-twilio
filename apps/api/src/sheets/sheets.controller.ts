/**
 * Google Sheets & Gmail endpoints.
 *
 *  GET    /api/sheets/status                   status of both Google connections
 *  GET    /api/sheets/connect-url?portal=      Google consent URL for that account
 *  DELETE /api/sheets?portal=                  disconnect that account
 *  GET    /api/sheets/spreadsheets?portal=     all spreadsheets that account can open
 *  GET    /api/sheets/tabs/:spreadsheetId      tabs of one spreadsheet
 *  POST   /api/sheets/push                     post-call status push
 *  GET    /api/sheets/follow-ups               recent follow-up emails
 *  POST   /api/sheets/follow-ups/:id/cancel    cancel a pending email
 *  GET    /api/sheets/follow-ups/:id/message   rendered email (for contact forms)
 *  POST   /api/sheets/follow-ups/:id/sent      contact-form follow-up sent by hand
 *  POST   /api/email-finder/start              queue a tab's rows for the email finder
 *  GET    /api/email-finder/status             progress for a tab
 *  POST   /api/email-finder/deepen             Deepen on: more addresses for rows that have one
 *  GET    /api/email-finder/deepen/status      Deepen progress for a tab (off = no job or PAUSED)
 *  POST   /api/email-finder/phones             Phone Hunter on: more numbers for a tab's rows
 *  GET    /api/email-finder/phones/status      Phone Hunter progress for a tab (off = no job or PAUSED)
 *  POST   /api/sheets/more-phone-numbers       give every U.S. Conquest tab its column
 *  GET    /api/sheets/bounces                  addresses outreach no longer emails
 *  DELETE /api/sheets/bounces/:address         allow a bounced address again
 *  POST   /api/email-finder/:jobId/{pause|resume|cancel}
 *  POST   /api/email-finder/worker/{claim|results|heartbeat}   (worker token)
 *  POST   /api/sheets/timezone-check           check/learn from U.S. Conquest
 *  GET    /webhooks/google-sheets/oauth/callback   Google redirect (no JWT)
 *
 * Only the endpoints that are inherently one-account-at-a-time take a `portal`
 * ("default" = the martial-arts account, "magenta" = the job portal). Every
 * spreadsheet operation is routed by the spreadsheet itself, so the Dial pages
 * need no idea which Google account owns the file.
 */

import { timingSafeEqual } from 'crypto';

import {
  BadRequestException,
  Body,
  CanActivate,
  ExecutionContext,
  Injectable,
  ServiceUnavailableException,
  UnauthorizedException,
  Controller,
  Delete,
  Get,
  HttpCode,
  Logger,
  Param,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Throttle } from '@nestjs/throttler';
import {
  pushCallResultSchema,
  SHEETS_PORTALS,
  type PushCallResultDto,
  type SheetsFollowUpMessageDto,
  type SheetsPortal,
} from '@pstn-twilio/shared';
import type { Request, Response } from 'express';
import { z } from 'zod';

import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { ZodValidationPipe } from '../common/zod.pipe';

import { ContactFormService } from './contact-form.service';
import { EmailFinderService, type FinderMode } from './email-finder.service';
import { EmailSuppressionService } from './email-suppression.service';
import { FollowUpRenderer } from './follow-up-renderer.service';
import { SheetsConfig } from './sheets.config';
import { SheetsService, SheetsUnavailableError } from './sheets.service';
import { extractEmails, joinRecipients } from './sheets.util';

type AuthedRequest = Request & { user: { id: string } };

/**
 * Which Google account an endpoint that is inherently one-account-at-a-time
 * works as: the Drive file list, the tab list, connecting and disconnecting.
 * Spreadsheet operations do not take one — SheetsService routes those by the
 * spreadsheet itself, so a job-portal sheet is never pushed with the other
 * account's token.
 */
export function portalFrom(value: unknown): SheetsPortal {
  const wanted = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return SHEETS_PORTALS.find((p) => p === wanted) ?? 'default';
}

// Google API failures are user-actionable (not connected, no access, bad tab):
// surface the message as a 400 instead of a 500.
export async function userFacing<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (err) {
    if (err instanceof SheetsUnavailableError) throw new BadRequestException(err.message);
    throw err;
  }
}

@Controller('sheets')
@UseGuards(JwtAuthGuard)
export class SheetsController {
  constructor(
    private readonly sheets: SheetsService,
    private readonly renderer: FollowUpRenderer,
    private readonly bounces: EmailSuppressionService,
  ) {}

  @Get('status')
  status(@Req() req: AuthedRequest) {
    return this.sheets.status(req.user.id);
  }

  @Get('connect-url')
  connectUrl(@Req() req: AuthedRequest, @Query('portal') portal: unknown) {
    const which = portalFrom(portal);
    return userFacing(
      Promise.resolve().then(() => ({ url: this.sheets.authorizationUrl(req.user.id, which) })),
    );
  }

  @Delete()
  async disconnect(@Req() req: AuthedRequest, @Query('portal') portal: unknown) {
    await this.sheets.disconnect(req.user.id, portalFrom(portal));
    return { ok: true };
  }

  /** The Drive list is per account: the picker asks for the portal it works as. */
  @Get('spreadsheets')
  spreadsheets(@Req() req: AuthedRequest, @Query('portal') portal: unknown) {
    return userFacing(this.sheets.listSpreadsheets(req.user.id, portalFrom(portal)));
  }

  @Get('tabs/:spreadsheetId')
  tabs(
    @Req() req: AuthedRequest,
    @Param('spreadsheetId') spreadsheetId: string,
    @Query('portal') portal: unknown,
  ) {
    // Without a portal the spreadsheet decides, so /magenta's picker can list a
    // tab of a workbook only the job-portal account can open.
    const which = portal === undefined ? undefined : portalFrom(portal);
    return userFacing(this.sheets.listSheetTabs(req.user.id, spreadsheetId, which));
  }

  /** The tab's phone numbers for the Dial page's sheet dialer (?tab=<title>). */
  @Get('dial-list/:spreadsheetId')
  dialList(
    @Req() req: AuthedRequest,
    @Param('spreadsheetId') spreadsheetId: string,
    @Query('tab') tab: unknown,
  ) {
    if (typeof tab !== 'string' || !tab.trim() || tab.length > 200) {
      throw new BadRequestException('Pick a tab.');
    }
    return userFacing(this.sheets.dialList(req.user.id, spreadsheetId, tab));
  }

  @Post('push')
  @HttpCode(200)
  @Throttle({ short: { limit: 30, ttl: 60_000 } })
  push(
    @Req() req: AuthedRequest,
    @Body(new ZodValidationPipe(pushCallResultSchema)) body: PushCallResultDto,
  ) {
    return userFacing(this.sheets.pushCallResult(req.user.id, body));
  }

  @Get('follow-ups')
  followUps(@Req() req: AuthedRequest) {
    return this.sheets.listFollowUps(req.user.id);
  }

  @Post('follow-ups/:id/cancel')
  @HttpCode(200)
  async cancelFollowUp(@Req() req: AuthedRequest, @Param('id') id: string) {
    await this.sheets.cancelFollowUp(req.user.id, id);
    return { ok: true };
  }

  @Get('follow-ups/:id/message')
  async followUpMessage(
    @Req() req: AuthedRequest,
    @Param('id') id: string,
  ): Promise<SheetsFollowUpMessageDto> {
    const log = await this.sheets.followUpLog(req.user.id, id);
    if (!log.emailTemplate) throw new BadRequestException('This push has no follow-up email.');
    const rendered = await this.renderer.render(log, req.user.id);
    if (!rendered) throw new BadRequestException('The follow-up needs data this lead lacks.');
    return { subject: rendered.subject, body: rendered.body, contactFormUrl: log.contactFormUrl };
  }

  @Post('follow-ups/:id/sent')
  @HttpCode(200)
  async markFollowUpSent(@Req() req: AuthedRequest, @Param('id') id: string) {
    await this.sheets.markFollowUpSent(req.user.id, id);
    return { ok: true };
  }

  /** Addresses that hard-bounced: no outreach email goes to them. */
  @Get('bounces')
  listBounces(@Req() req: AuthedRequest) {
    return this.bounces.list(req.user.id);
  }

  @Delete('bounces/:address')
  async allowBounced(@Req() req: AuthedRequest, @Param('address') address: string) {
    if (!(await this.bounces.remove(req.user.id, address))) {
      throw new BadRequestException('That address is not on the bounce list.');
    }
    return { ok: true };
  }

  @Post('timezone-check')
  @HttpCode(200)
  @Throttle({ short: { limit: 2, ttl: 60_000 } })
  timezoneCheck(@Req() req: AuthedRequest) {
    return userFacing(this.sheets.checkConquest(req.user.id));
  }

  /**
   * Give every tab of "U.S. Conquest" the Phone Hunter's `morePhoneNumbers`
   * column. Idempotent: a tab that has it is reported and left alone.
   */
  @Post('more-phone-numbers')
  @HttpCode(200)
  @Throttle({ short: { limit: 2, ttl: 60_000 } })
  morePhoneNumbers(@Req() req: AuthedRequest) {
    return userFacing(this.sheets.morePhoneNumbersTabs(req.user.id));
  }
}

@Controller('webhooks/google-sheets')
export class GoogleSheetsOAuthController {
  private readonly logger = new Logger(GoogleSheetsOAuthController.name);

  constructor(
    private readonly sheets: SheetsService,
    private readonly cfg: SheetsConfig,
  ) {}

  @Get('oauth/callback')
  async callback(
    @Query('code') code: string | undefined,
    @Query('state') state: string | undefined,
    @Query('error') error: string | undefined,
    @Res() res: Response,
  ): Promise<void> {
    const back = (params: Record<string, string>) =>
      res.redirect(302, `${this.cfg.webAppUrl}/settings/sheets?${new URLSearchParams(params)}`);

    if (error || !code || !state) {
      back({ error: error ?? 'cancelled' });
      return;
    }
    try {
      // Returns which of the two accounts was connected, so Settings can say so.
      const portal = await this.sheets.completeAuthorization(code, state);
      back({ connected: '1', portal });
    } catch (err) {
      this.logger.warn(`Google Sheets OAuth callback failed: ${(err as Error).message}`);
      back({
        error:
          err instanceof SheetsUnavailableError ? err.message : 'Google Sheets connection failed.',
      });
    }
  }
}

type TabQuery = { spreadsheetId?: string; sheetTitle?: string; mode?: string };

function modeFrom(body: TabQuery): FinderMode {
  const mode = String(body.mode ?? '')
    .trim()
    .toUpperCase();
  return mode === 'ENRICH' || mode === 'PROFILE' || mode === 'DEEPEN' || mode === 'PHONE'
    ? mode
    : 'EMAIL';
}

function tabFrom(body: TabQuery): { spreadsheetId: string; sheetTitle: string } {
  const spreadsheetId = body.spreadsheetId?.trim();
  const sheetTitle = body.sheetTitle;
  if (!spreadsheetId || !sheetTitle) {
    throw new BadRequestException('spreadsheetId and sheetTitle are required.');
  }
  return { spreadsheetId, sheetTitle };
}

@Controller('email-finder')
@UseGuards(JwtAuthGuard)
export class EmailFinderController {
  constructor(private readonly finder: EmailFinderService) {}

  @Post('start')
  @HttpCode(200)
  start(@Req() req: AuthedRequest, @Body() body: TabQuery) {
    const { spreadsheetId, sheetTitle } = tabFrom(body);
    return userFacing(this.finder.start(req.user.id, spreadsheetId, sheetTitle, 'EMAIL'));
  }

  /**
   * Enrichment mode: fill the tab's facebook/instagram/youtube/twitter/
   * linkedin/tiktok columns with the profiles the worker can verify.
   * A separate job from the address hunt, so a tab can run both.
   */
  @Post('enrich')
  @HttpCode(200)
  enrich(@Req() req: AuthedRequest, @Body() body: TabQuery) {
    const { spreadsheetId, sheetTitle } = tabFrom(body);
    return userFacing(this.finder.start(req.user.id, spreadsheetId, sheetTitle, 'ENRICH'));
  }

  /**
   * Profile mode: read what each row's school publishes about itself (its
   * programmes, instructors, timetable, events) so the Status cell's three
   * sentences can be built from facts. Writes no sheet column; a separate job
   * from the address hunt and the social enrichment.
   */
  @Post('profile')
  @HttpCode(200)
  profile(@Req() req: AuthedRequest, @Body() body: TabQuery) {
    const { spreadsheetId, sheetTitle } = tabFrom(body);
    return userFacing(this.finder.start(req.user.id, spreadsheetId, sheetTitle, 'PROFILE'));
  }

  /**
   * Deepen on: re-research the tab's rows that already have an address and add
   * every new address after them. Turning it off is the job's pause.
   */
  @Post('deepen')
  @HttpCode(200)
  deepen(@Req() req: AuthedRequest, @Body() body: TabQuery) {
    const { spreadsheetId, sheetTitle } = tabFrom(body);
    return userFacing(this.finder.start(req.user.id, spreadsheetId, sheetTitle, 'DEEPEN'));
  }

  /** Deepen progress for the selected tab (same shape as `status`, plus `deepen`). */
  @Get('deepen/status')
  deepenStatus(@Req() req: AuthedRequest, @Query() query: TabQuery) {
    const { spreadsheetId, sheetTitle } = tabFrom(query);
    return this.finder.status(req.user.id, spreadsheetId, sheetTitle, 'DEEPEN');
  }

  /** Profile progress for the selected tab (same shape as `status`). */
  @Get('profile/status')
  profileStatus(@Req() req: AuthedRequest, @Query() query: TabQuery) {
    const { spreadsheetId, sheetTitle } = tabFrom(query);
    return this.finder.status(req.user.id, spreadsheetId, sheetTitle, 'PROFILE');
  }

  @Get('status')
  status(@Req() req: AuthedRequest, @Query() query: TabQuery & { mode?: string }) {
    const { spreadsheetId, sheetTitle } = tabFrom(query);
    return this.finder.status(req.user.id, spreadsheetId, sheetTitle, modeFrom(query));
  }

  /** Enrichment progress for the selected tab (same shape as `status`). */
  @Get('enrich/status')
  enrichStatus(@Req() req: AuthedRequest, @Query() query: TabQuery) {
    const { spreadsheetId, sheetTitle } = tabFrom(query);
    return this.finder.status(req.user.id, spreadsheetId, sheetTitle, 'ENRICH');
  }

  /**
   * Phone Hunter on: hunt the numbers each row's school publishes beyond its
   * phoneNumber cell and write them into the tab's morePhoneNumbers column.
   * Turning it off is the job's pause. The column is created if the tab has none.
   */
  @Post('phones')
  @HttpCode(200)
  phoneHunterOn(@Req() req: AuthedRequest, @Body() body: TabQuery) {
    const { spreadsheetId, sheetTitle } = tabFrom(body);
    return userFacing(this.finder.start(req.user.id, spreadsheetId, sheetTitle, 'PHONE'));
  }

  /** Phone Hunter progress for the selected tab (same shape as `status`, plus `phones`). */
  @Get('phones/status')
  phoneHunterStatus(@Req() req: AuthedRequest, @Query() query: TabQuery) {
    const { spreadsheetId, sheetTitle } = tabFrom(query);
    return this.finder.status(req.user.id, spreadsheetId, sheetTitle, 'PHONE');
  }

  @Post(':jobId/pause')
  @HttpCode(200)
  pause(@Req() req: AuthedRequest, @Param('jobId') jobId: string) {
    return this.finder.setStatus(req.user.id, jobId, 'PAUSED');
  }

  @Post(':jobId/resume')
  @HttpCode(200)
  resume(@Req() req: AuthedRequest, @Param('jobId') jobId: string) {
    return this.finder.setStatus(req.user.id, jobId, 'RUNNING');
  }

  @Post(':jobId/cancel')
  @HttpCode(200)
  cancel(@Req() req: AuthedRequest, @Param('jobId') jobId: string) {
    return this.finder.setStatus(req.user.id, jobId, 'CANCELLED');
  }
}

/** The email finder worker on the user's PC authenticates with a shared token. */
@Injectable()
export class FinderWorkerGuard implements CanActivate {
  constructor(private readonly config: ConfigService) {}

  canActivate(context: ExecutionContext): boolean {
    const expected = this.config.get<string>('EMAIL_FINDER_WORKER_TOKEN')?.trim();
    if (!expected) throw new ServiceUnavailableException('EMAIL_FINDER_WORKER_TOKEN is not set.');
    const given = context.switchToHttp().getRequest<Request>().headers['x-worker-token'];
    const a = Buffer.from(typeof given === 'string' ? given : '');
    const b = Buffer.from(expected);
    if (a.length !== b.length || !timingSafeEqual(a, b)) throw new UnauthorizedException();
    return true;
  }
}

@Controller('email-finder/worker')
@UseGuards(FinderWorkerGuard)
export class EmailFinderWorkerController {
  constructor(
    private readonly finder: EmailFinderService,
    private readonly forms: ContactFormService,
  ) {}

  @Post('heartbeat')
  @HttpCode(200)
  async heartbeat() {
    await this.finder.heartbeat();
    return { ok: true };
  }

  @Post('claim')
  @HttpCode(200)
  async claim(@Body() body: { max?: number }) {
    return { rows: await this.finder.claim(Number(body?.max) || 3) };
  }

  @Post('results')
  @HttpCode(200)
  results(@Body() body: unknown) {
    const parsed = finderResultsSchema.safeParse(body);
    if (!parsed.success) {
      // Name the fields so a worker/API version mismatch shows up in the worker log.
      const issues = parsed.error.issues
        .slice(0, 3)
        .map((i) => `${i.path.join('.')}: ${i.message}`)
        .join('; ');
      throw new BadRequestException(`Invalid email finder results (${issues}).`);
    }
    return this.finder.submit(parsed.data.results);
  }

  @Post('forms/claim')
  @HttpCode(200)
  async claimForms() {
    return { forms: await this.forms.claim() };
  }

  @Post('forms/:id/arm')
  @HttpCode(200)
  armForm(@Param('id') id: string, @Body() body: unknown) {
    const parsed = formReceiptSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException('Invalid form lease.');
    return this.forms.arm(id, parsed.data.leaseToken);
  }

  @Post('forms/:id/result')
  @HttpCode(200)
  formResult(@Param('id') id: string, @Body() body: unknown) {
    const parsed = formReceiptSchema
      .extend({
        status: z.enum(['SENT', 'MANUAL', 'FAILED']),
        notes: z.string().max(500).optional(),
      })
      .safeParse(body);
    if (!parsed.success) throw new BadRequestException('Invalid form result.');
    return this.forms.complete(id, parsed.data.leaseToken, parsed.data.status, parsed.data.notes);
  }
}

const formReceiptSchema = z.object({ leaseToken: z.string().uuid() });
const publicHttpUrl = z
  .string()
  .max(1000)
  .url()
  .refine((v) => /^https?:\/\//i.test(v));
const oneEmail = z.string().max(254).email();
/** The valid addresses of a list, in order, each once; anything else is dropped. */
function validAddresses(list: string): string[] {
  const parts = list
    .split(/[,;\s]+/)
    .map((p) => p.trim())
    .filter(Boolean);
  // Valid for zod AND read back whole by extractEmails, which every later step
  // uses: o'brien@x.com would otherwise come back as brien@x.com.
  const whole = parts.filter(
    (p) => oneEmail.safeParse(p).success && extractEmails(p)[0]?.toLowerCase() === p.toLowerCase(),
  );
  return extractEmails(whole.join(' '));
}
// Every address the worker found for a school, best first: "a@x.com, b@y.com".
// The list is stored de-duplicated; a part that isn't one valid address is
// dropped rather than rejecting the result, because a rejected result is
// researched again from scratch and rejected again, round after round. Its
// length is not capped here either: the service keeps the whole addresses that
// fit the 2,000-character column and notes the rest (addressOutcome).
const emailList = z
  .string()
  .max(20_000)
  .refine((v) => validAddresses(v).length > 0, 'Invalid email')
  .transform((v) => joinRecipients(validAddresses(v))!);
export const finderResultsSchema = z.object({
  results: z
    .array(
      z
        .object({
          id: z.string().uuid(),
          leaseToken: z.string().uuid(),
          status: z.enum(['FOUND', 'CONTACT_FORM', 'NOT_FOUND', 'FAILED', 'RETRY']),
          email: emailList.nullish(),
          emailType: z.enum(['decision-maker', 'business', 'staff']).nullish(),
          confidence: z.number().int().min(0).max(100).nullish(),
          sourceUrl: publicHttpUrl.nullish(),
          decisionMaker: z.string().max(200).nullish(),
          contactFormUrl: publicHttpUrl.nullish(),
          notes: z.string().max(1000).nullish(),
          method: z.string().max(200).nullish(),
          // Cleaned field by field in the service: one odd link mustn't reject a result.
          enrichment: z.record(z.string().max(1000)).nullish(),
          // Profile mode's facts. Cleaned by cleanProfile in the service, which
          // also decides whether there is anything worth a sentence.
          profile: z.unknown().optional(),
          // Phone Hunter's numbers, as the worker found them (any common form;
          // the service stores each as E.164). Kept loose on purpose: a result
          // rejected here would be researched again from scratch, round after
          // round, so a malformed number is dropped rather than the result.
          phones: z.array(z.string().max(40)).max(40).nullish(),
          researchComplete: z.boolean(),
          // Seconds. The worker's phone pause is time arithmetic, so it arrives
          // with a fraction; demanding an integer rejected the whole result
          // ("results.0.retryAfter: Expected integer, received float") and every
          // deferred row was silently dropped.
          retryAfter: z
            .number()
            .finite()
            .transform((seconds) => Math.round(seconds))
            .refine((seconds) => seconds >= 60 && seconds <= 86400, {
              message: 'retryAfter must be between 60 and 86400 seconds',
            })
            .optional(),
          // Which pass produced this result. Enrichment rows succeed on a social
          // profile alone, profile rows on facts alone and phone rows on numbers
          // alone, so those are the cases where FOUND carries no email.
          mode: z.enum(['EMAIL', 'ENRICH', 'PROFILE', 'DEEPEN', 'PHONE']).optional(),
        })
        .superRefine((r, ctx) => {
          const factsOnly = r.mode === 'ENRICH' || r.mode === 'PROFILE' || r.mode === 'PHONE';
          if (r.status === 'FOUND' && !r.email && !factsOnly)
            ctx.addIssue({ code: 'custom', message: 'FOUND requires email' });
          if (r.mode === 'ENRICH' && !r.enrichment && r.status === 'FOUND') {
            ctx.addIssue({
              code: 'custom',
              message: 'An enrichment FOUND needs at least one social link',
            });
          }
          if (r.mode === 'PROFILE' && !r.profile && r.status === 'FOUND') {
            ctx.addIssue({
              code: 'custom',
              message: 'A profile FOUND needs the facts it found',
            });
          }
          if (r.mode === 'PHONE' && r.status === 'FOUND' && !(r.phones ?? []).length) {
            ctx.addIssue({
              code: 'custom',
              message: 'A phone FOUND needs at least one number',
            });
          }
          if (
            r.status === 'CONTACT_FORM' &&
            (!r.contactFormUrl || !r.researchComplete || r.email)
          ) {
            ctx.addIssue({
              code: 'custom',
              message: 'CONTACT_FORM requires complete research and no email',
            });
          }
        }),
    )
    .min(1)
    .max(50),
});
