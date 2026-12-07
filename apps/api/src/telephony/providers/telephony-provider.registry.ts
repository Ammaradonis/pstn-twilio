import { Injectable } from '@nestjs/common';

import { BulkvsProvider } from './bulkvs/bulkvs.provider';
import { FreeswitchProvider } from './freeswitch/freeswitch.provider';
import { SignalwireProvider } from './signalwire/signalwire.provider';
import type { TelephonyProvider, TelephonyProviderId } from './telephony-provider.interface';

/**
 * Resolves provider adapters by id.
 *
 * `signalwire` is registered but can never be the *active* provider: it reports
 * `isConfigured() === false` and this registry refuses to hand it out for a call
 * path. That is a deliberate belt — a future edit that tries to select it fails
 * loudly at the registry rather than half-working in production.
 */
@Injectable()
export class TelephonyProviderRegistry {
  constructor(
    private readonly freeswitch: FreeswitchProvider,
    private readonly bulkvs: BulkvsProvider,
    private readonly signalwire: SignalwireProvider,
  ) {}

  mediaServer(): FreeswitchProvider {
    return this.freeswitch;
  }

  carrier(): BulkvsProvider {
    return this.bulkvs;
  }

  list(): TelephonyProvider[] {
    return [this.freeswitch, this.bulkvs, this.signalwire];
  }

  /** Throws for anything that is not a configured, call-path-capable provider. */
  requireActiveForCalls(): FreeswitchProvider {
    if (!this.freeswitch.isConfigured()) {
      throw new Error('The FreeSWITCH media server is not configured; no call can be placed.');
    }
    return this.freeswitch;
  }

  get(id: TelephonyProviderId): TelephonyProvider {
    const provider = this.list().find((candidate) => candidate.id === id);
    if (!provider) throw new Error(`Unknown telephony provider: ${id}`);
    if (!provider.isConfigured()) {
      throw new Error(`Telephony provider ${id} is not configured and cannot be used.`);
    }
    return provider;
  }
}
