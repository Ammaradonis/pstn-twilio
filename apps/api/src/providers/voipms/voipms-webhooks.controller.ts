import { Controller, Get, HttpCode, Logger, Post, Query, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';

import { VoipmsService } from './voipms.service';

/**
 * The VoIP.ms inbound message callback.
 *
 * This controller lives at `/webhooks/voipms/message` — outside the `/api` prefix,
 * because `main.ts` excludes `webhooks/(.*)` from the global prefix and VoIP.ms
 * expects a plain public URL.
 *
 * It is intentionally **not** JWT-authenticated (VoIP.ms is not a user). It is
 * authenticated by an unguessable secret carried in the callback URL and compared
 * timing-safely, because VoIP.ms cannot sign a callback body. The secret is *not*
 * the API password: a leaked callback URL must not be a leak of the account's REST
 * credentials.
 *
 * Both GET and POST are accepted because the provider's configuration allows
 * either, and the response is always HTTP 200 with a short text body — retrying a
 * callback we have already stored would only create noise.
 */
@Controller('webhooks/voipms')
export class VoipmsWebhooksController {
  private readonly logger = new Logger(VoipmsWebhooksController.name);

  constructor(private readonly service: VoipmsService) {}

  @Get('message')
  @HttpCode(200)
  async inboundGet(
    @Req() req: Request,
    @Res() res: Response,
    @Query() query: Record<string, string>,
  ) {
    return this.handle(query, req, res);
  }

  @Post('message')
  @HttpCode(200)
  async inboundPost(
    @Req() req: Request,
    @Res() res: Response,
    @Query() query: Record<string, string>,
  ) {
    const body =
      req.body && typeof req.body === 'object' ? (req.body as Record<string, string>) : {};
    return this.handle({ ...query, ...body }, req, res);
  }

  /**
   * A health probe an operator can hit from the portal after configuring the URL:
   * it answers without touching anything and says only whether the secret is set.
   */
  @Get('ping')
  @HttpCode(200)
  ping(): { ok: boolean; configured: boolean } {
    return { ok: true, configured: this.service.webhookConfigured };
  }

  private async handle(params: Record<string, string>, req: Request, res: Response): Promise<void> {
    const secret =
      params['token'] ??
      params['secret'] ??
      (typeof req.headers['x-voipms-secret'] === 'string' ? req.headers['x-voipms-secret'] : null);

    const result = await this.service.handleInboundMessage({ params, secret }).catch((error) => {
      this.logger.warn(`Inbound VoIP.ms message failed: ${String(error).slice(0, 200)}`);
      return { accepted: false, reason: 'error' } as const;
    });

    if (!result.accepted) {
      this.logger.warn(`Inbound VoIP.ms message rejected: ${result.reason}`);
    }
    res
      .status(200)
      .type('text/plain')
      .send(result.accepted ? 'ok' : 'ignored');
  }
}
