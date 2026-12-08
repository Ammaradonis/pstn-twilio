import { Injectable, Logger, type ExecutionContext, type NestMiddleware } from '@nestjs/common';
import { ThrottlerGuard } from '@nestjs/throttler';
import type { NextFunction, Request, Response } from 'express';

import { signalwireClientIp } from './signalwire-guards';

/**
 * One line per request: method, PATH WITHOUT QUERY, status, duration. The query string
 * is dropped because call-history search carries phone digits; headers and bodies are
 * never logged (they carry bearer tokens, SIP passwords and Basic credentials).
 */
@Injectable()
export class SignalwireHttpLogger implements NestMiddleware {
  private readonly logger = new Logger('SignalwireHTTP');

  use(req: Request, res: Response, next: NextFunction): void {
    const start = process.hrtime.bigint();
    const path = (req.originalUrl ?? '').split('?')[0];
    res.on('finish', () => {
      const ms = Number((process.hrtime.bigint() - start) / 1_000_000n);
      const line = `${req.method} ${path} status=${res.statusCode} dur_ms=${ms}`;
      if (res.statusCode >= 500) this.logger.error(line);
      else if (res.statusCode >= 400) this.logger.warn(line);
      else this.logger.log(line);
    });
    next();
  }
}

/** Rate limits keyed on Fly's client address (a forged X-Forwarded-For cannot reset them). */
@Injectable()
export class SignalwireThrottlerGuard extends ThrottlerGuard {
  protected override async getTracker(req: Record<string, unknown>): Promise<string> {
    return signalwireClientIp(req as unknown as Request) || 'unknown';
  }

  protected override async shouldSkip(context: ExecutionContext): Promise<boolean> {
    // WebSocket handshakes are authenticated in the gateway; throttle HTTP only.
    return context.getType() !== 'http';
  }
}
