/**
 * WhatsApp outreach endpoints.
 *
 *  GET    /api/whatsapp/settings                 the user's limits
 *  PUT    /api/whatsapp/settings                 change them (the dashboard)
 *  POST   /api/whatsapp/start                    queue (or re-scan) a tab's run
 *  GET    /api/whatsapp/status                   progress for a tab
 *  GET    /api/whatsapp/preview                  one tag's four DMs, personalised
 *  POST   /api/whatsapp/:runId/{pause|resume|cancel}
 *  POST   /api/whatsapp/threads/:threadId/retry  give one number another go
 *  POST   /api/whatsapp/worker/{heartbeat|claim|results}   (worker token, the A20e)
 */

import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Post,
  Put,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  CALL_STATUS_TAGS,
  WHATSAPP_THREAD_STATUSES,
  type CallStatusTag,
} from '@pstn-twilio/shared';
import { z } from 'zod';

import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { ZodValidationPipe } from '../common/zod.pipe';

import { FinderWorkerGuard, userFacing } from './sheets.controller';
import { WhatsAppService } from './whatsapp.service';

type AuthedRequest = Request & { user: { id: string } };

const tagSchema = z.enum(CALL_STATUS_TAGS);
const settingsSchema = z.object({
  dailyLimit: z.number().int().min(1).max(150).optional(),
  hourlyLimit: z.number().int().min(1).max(40).optional(),
  gapSeconds: z.number().int().min(30).max(3600).optional(),
  windowStart: z.number().int().min(0).max(24).optional(),
  windowEnd: z.number().int().min(0).max(24).optional(),
  timeZone: z.string().max(64).optional(),
  paused: z.boolean().optional(),
});
const startSchema = z.object({
  spreadsheetId: z.string().min(1).max(200),
  sheetTitle: z.string().min(1).max(200),
  tags: z.array(tagSchema).max(20).optional(),
  settings: settingsSchema.optional(),
});
const resultSchema = z.object({
  id: z.string().uuid(),
  leaseToken: z.string().uuid(),
  status: z.enum(WHATSAPP_THREAD_STATUSES as [string, ...string[]]),
  note: z.string().max(1000).nullish(),
  via: z.string().max(40).nullish(),
});

function tabFrom(query: { spreadsheetId?: string; sheetTitle?: string }) {
  const spreadsheetId = query.spreadsheetId?.trim();
  const sheetTitle = query.sheetTitle;
  if (!spreadsheetId || !sheetTitle) {
    throw new BadRequestException('spreadsheetId and sheetTitle are required.');
  }
  return { spreadsheetId, sheetTitle };
}

@Controller('whatsapp')
@UseGuards(JwtAuthGuard)
export class WhatsAppController {
  constructor(private readonly whatsapp: WhatsAppService) {}

  @Get('settings')
  settings(@Req() req: AuthedRequest) {
    return this.whatsapp.settings(req.user.id);
  }

  @Put('settings')
  saveSettings(
    @Req() req: AuthedRequest,
    @Body(new ZodValidationPipe(settingsSchema)) body: z.infer<typeof settingsSchema>,
  ) {
    return this.whatsapp.saveSettings(req.user.id, body);
  }

  /** Start (or re-scan) the tab's run with the tags and limits given now. */
  @Post('start')
  @HttpCode(200)
  start(
    @Req() req: AuthedRequest,
    @Body(new ZodValidationPipe(startSchema)) body: z.infer<typeof startSchema>,
  ) {
    return userFacing(
      this.whatsapp.start(req.user.id, {
        ...body,
        tags: body.tags as CallStatusTag[] | undefined,
      }),
    );
  }

  @Get('status')
  status(
    @Req() req: AuthedRequest,
    @Query() query: { spreadsheetId?: string; sheetTitle?: string },
  ) {
    const { spreadsheetId, sheetTitle } = tabFrom(query);
    return this.whatsapp.status(req.user.id, spreadsheetId, sheetTitle);
  }

  @Get('preview')
  preview(
    @Req() req: AuthedRequest,
    @Query() query: { spreadsheetId?: string; sheetTitle?: string; tag?: string },
  ) {
    const { spreadsheetId, sheetTitle } = tabFrom(query);
    if (!query.tag) throw new BadRequestException('tag is required.');
    return userFacing(this.whatsapp.preview(req.user.id, spreadsheetId, sheetTitle, query.tag));
  }

  @Post(':runId/pause')
  @HttpCode(200)
  pause(@Req() req: AuthedRequest, @Param('runId') runId: string) {
    return this.whatsapp.setRunStatus(req.user.id, runId, 'PAUSED');
  }

  @Post(':runId/resume')
  @HttpCode(200)
  resume(@Req() req: AuthedRequest, @Param('runId') runId: string) {
    return this.whatsapp.setRunStatus(req.user.id, runId, 'RUNNING');
  }

  @Post(':runId/cancel')
  @HttpCode(200)
  cancel(@Req() req: AuthedRequest, @Param('runId') runId: string) {
    return this.whatsapp.setRunStatus(req.user.id, runId, 'CANCELLED');
  }

  @Post('threads/:threadId/retry')
  @HttpCode(200)
  retry(@Req() req: AuthedRequest, @Param('threadId') threadId: string) {
    return this.whatsapp.retryThread(req.user.id, threadId);
  }
}

/** The runner on the user's PC (it drives the A20e) authenticates like the finder's. */
@Controller('whatsapp/worker')
@UseGuards(FinderWorkerGuard)
export class WhatsAppWorkerController {
  constructor(private readonly whatsapp: WhatsAppService) {}

  @Post('heartbeat')
  @HttpCode(200)
  async heartbeat() {
    await this.whatsapp.heartbeat();
    return { ok: true };
  }

  @Post('claim')
  @HttpCode(200)
  claim(@Body() body: { max?: number }) {
    return this.whatsapp.claim(Number(body?.max) || 5);
  }

  @Post('results')
  @HttpCode(200)
  results(@Body() body: unknown) {
    const parsed = z.object({ results: z.array(resultSchema).min(1).max(20) }).safeParse(body);
    if (!parsed.success) {
      const issues = parsed.error.issues
        .slice(0, 3)
        .map((i) => `${i.path.join('.')}: ${i.message}`)
        .join('; ');
      throw new BadRequestException(`Invalid WhatsApp results (${issues}).`);
    }
    return this.whatsapp.results(parsed.data.results as never);
  }
}
