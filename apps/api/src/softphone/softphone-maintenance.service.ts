import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';

import { SoftphoneBridgeService } from './softphone-bridge.service';
import { SoftphoneIntentsService } from './softphone-intents.service';
import { SoftphoneConfig } from './softphone.config';

/**
 * Periodic housekeeping: prune expired intents and settled bridge commands.
 *
 * Starts nothing at all when the platform is disabled, so an environment without
 * softphone configuration has no timers, no writes and no log noise. This mirrors
 * how the recording archiver only runs when R2 is configured.
 */
@Injectable()
export class SoftphoneMaintenanceService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(SoftphoneMaintenanceService.name);
  private timer: ReturnType<typeof setInterval> | null = null;

  private static readonly INTERVAL_MS = 30 * 60 * 1000;

  constructor(
    private readonly config: SoftphoneConfig,
    private readonly intents: SoftphoneIntentsService,
    private readonly bridge: SoftphoneBridgeService,
  ) {}

  onModuleInit(): void {
    if (!this.config.env.enabled) return;
    // A single timer per API machine. The operations it runs are idempotent
    // deletes, so two machines doing them concurrently is harmless.
    this.timer = setInterval(() => {
      void this.runOnce();
    }, SoftphoneMaintenanceService.INTERVAL_MS);
    // Never hold the process open for housekeeping.
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async runOnce(): Promise<{ intents: number; commands: number }> {
    if (!this.config.env.enabled) return { intents: 0, commands: 0 };
    try {
      const [intents, commands] = await Promise.all([this.intents.prune(), this.bridge.prune()]);
      return { intents, commands };
    } catch (error) {
      this.logger.warn(
        `Softphone housekeeping failed: ${error instanceof Error ? error.message : 'unknown'}`,
      );
      return { intents: 0, commands: 0 };
    }
  }
}
