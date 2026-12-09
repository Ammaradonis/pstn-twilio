import { Controller, Get, HttpCode, Logger, Post, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';

import { PrismaService } from '../../prisma/prisma.service';
import { PstnWebhookEventsService } from '../pstn-webhook-events.service';
import { PstnConfig } from '../pstn.config';

import { TelnyxApiClient } from './telnyx-api.client';
import { TelnyxService } from './telnyx.service';

/**
 * The Telnyx webhook endpoint.
 *
 * `POST /webhooks/telnyx/message` — outside the `/api` prefix, like every other
 * webhook in this application.
 *
 * Security properties, in the order they are applied:
 *
 *  1. The **raw body** is used for the signature, not a re-serialised object. Nest
 *     is bootstrapped with `rawBody: true`, so `req.rawBody` is the exact bytes
 *     Telnyx signed; `JSON.stringify(parsed)` would break the signature on any
 *     change of key order or whitespace.
 *  2. The **Ed25519 signature is verified** against `TELNYX_WEBHOOK_PUBLIC_KEY`,
 *     with a timestamp tolerance so a captured request cannot be replayed later.
 *  3. The delivery is **persisted before it is acted on**, keyed by
 *     `telnyx:<event_type>:<data.id>`, so a retry is a no-op.
 *  4. A failure to verify is recorded with `signatureValid = false` and answered
 *     `401`. Telnyx will retry; a retry of an attack is still an attack.
 */
@Controller('webhooks/telnyx')
export class TelnyxWebhooksController {
  private readonly logger = new Logger(TelnyxWebhooksController.name);

  constructor(
    private readonly service: TelnyxService,
    private readonly client: TelnyxApiClient,
    private readonly config: PstnConfig,
    private readonly events: PstnWebhookEventsService,
    private readonly prisma: PrismaService,
  ) {}

  @Post('message')
  @HttpCode(200)
  async inbound(@Req() req: Request, @Res() res: Response): Promise<void> {
    const rawBody: Buffer =
      (req as Request & { rawBody?: Buffer }).rawBody ??
      Buffer.from(JSON.stringify(req.body ?? {}), 'utf8');

    const verification = this.client.verifyWebhook({
      publicKey: this.config.telnyxWebhookPublicKey,
      signature: header(req, 'telnyx-signature-ed25519'),
      timestamp: header(req, 'telnyx-timestamp'),
      rawBody,
    });

    let payload: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(rawBody.toString('utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        payload = parsed as Record<string, unknown>;
      }
    } catch {
      this.logger.warn('Telnyx webhook body was not JSON');
      res.status(400).json({ ok: false, reason: 'bad-json' });
      return;
    }

    const data = (payload['data'] ?? {}) as Record<string, unknown>;
    const eventType = typeof data['event_type'] === 'string' ? data['event_type'] : 'unknown';
    const eventId = typeof data['id'] === 'string' ? data['id'] : null;
    const dedupeKey = `telnyx:${eventType}:${eventId ?? hashOf(rawBody)}`;

    const claim = await this.events.claim({
      provider: 'TELNYX',
      eventType,
      dedupeKey,
      signatureValid: verification.valid,
      payload,
    });

    if (!verification.valid) {
      this.logger.warn(`Rejected Telnyx webhook ${eventType}: ${verification.reason}`);
      await this.events.markFailed(claim.id, `signature rejected: ${verification.reason}`);
      res.status(401).json({ ok: false, reason: 'signature' });
      return;
    }

    if (claim.duplicate) {
      // Acknowledge: the provider must stop retrying, and we must not act twice.
      res.status(200).json({ ok: true, duplicate: true });
      return;
    }

    try {
      const result = await this.service.handleWebhook({ eventType, payload });
      if (result.accepted) {
        await this.events.markProcessed(claim.id);
      } else {
        await this.events.markFailed(claim.id, result.reason);
      }
      res.status(200).json({ ok: true, stored: result.accepted, reason: result.reason });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'unknown';
      this.logger.warn(`Telnyx webhook ${eventType} processing failed: ${message}`);
      await this.events.markFailed(claim.id, message);
      // 500 so Telnyx retries a failure that might succeed next time.
      res.status(500).json({ ok: false });
    }
  }

  /** Lets an operator confirm the endpoint is reachable and the key is configured. */
  @Get('ping')
  @HttpCode(200)
  async ping(): Promise<{ ok: boolean; configured: boolean; recent: number }> {
    const recent = await this.prisma.pstnWebhookEvent
      .count({ where: { provider: 'TELNYX' } })
      .catch(() => 0);
    return { ok: true, configured: this.config.telnyxWebhookPublicKey !== null, recent };
  }
}

function header(req: Request, name: string): string | null {
  const value = req.headers[name];
  if (typeof value === 'string' && value.trim() !== '') return value.trim();
  return null;
}

function hashOf(body: Buffer): string {
  // A short, non-cryptographic identity is enough: the signature already proves
  // authenticity, and this only has to make a retry collide with its original.
  return body.length.toString(16);
}
