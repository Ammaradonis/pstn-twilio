import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type {
  CostLiveDto,
  CostSoftphone,
  MathHouseDto,
  MathHouseSectionDto,
} from '@pstn-twilio/shared';
import { COST_SOFTPHONES } from '@pstn-twilio/shared';

import { BulkvsCosts } from './carriers/bulkvs-costs';
import type { CarrierCosts } from './carriers/carrier';
import { SignalwireCosts } from './carriers/signalwire-costs';
import { TelnyxCosts } from './carriers/telnyx-costs';
import { TwilioCosts } from './carriers/twilio-costs';
import { VoipmsCosts } from './carriers/voipms-costs';
import { exact, totals } from './money';
import { serverLines } from './servers';

/** How long a carrier's answer is reused: the Dial page polls every 5 s. */
const TTL = { balance: 4_000, lastCharge: 15_000, rate: 120_000, mathHouse: 300_000 };
const WINDOW_DAYS = 30;

const MAGENTA_FLAT =
  'Magenta eSIM: calls go out on your flat-rate mobile plan, so each minute costs €0.00 here. There is no prepaid balance to read; the plan fee is on your Magenta bill.';

@Injectable()
export class CostsService {
  private readonly logger = new Logger(CostsService.name);
  private readonly carriers: Partial<Record<CostSoftphone, CarrierCosts>>;
  private readonly cache = new Map<string, { at: number; value: Promise<unknown> }>();

  constructor(config: ConfigService) {
    const env = (name: string) => {
      const v = config.get<string>(name);
      return typeof v === 'string' && v.trim() ? v.trim() : undefined;
    };
    this.carriers = {
      twilio: new TwilioCosts(env),
      bulkvs: new BulkvsCosts(env),
      signalwire: new SignalwireCosts(env),
      voipms: new VoipmsCosts(env),
      telnyx: new TelnyxCosts(env),
    };
  }

  static parse(softphone: string): CostSoftphone {
    if ((COST_SOFTPHONES as readonly string[]).includes(softphone))
      return softphone as CostSoftphone;
    throw new NotFoundException(`No softphone called "${softphone}".`);
  }

  /** Reuses an answer for `ttl` ms and shares one in-flight request between callers. */
  private cached<T>(key: string, ttl: number, load: () => Promise<T>, fresh = false): Promise<T> {
    const hit = this.cache.get(key);
    if (!fresh && hit && Date.now() - hit.at < ttl) return hit.value as Promise<T>;
    const value = load();
    this.cache.set(key, { at: Date.now(), value });
    // A failure isn't kept: the next poll asks again.
    value.catch(() => this.cache.delete(key));
    return value;
  }

  async live(softphone: CostSoftphone, to?: string, from?: string): Promise<CostLiveDto> {
    const carrier = this.carriers[softphone];
    if (!carrier) {
      return {
        softphone,
        carrierName: 'Magenta',
        balance: {
          amount: null,
          currency: 'EUR',
          fetchedAt: new Date().toISOString(),
          source: 'Magenta flat-rate plan',
          error: 'A flat-rate plan has no prepaid balance.',
        },
        lastCharge: null,
        lastChargeError: null,
        rate: {
          perMinute: 0,
          currency: 'EUR',
          incrementSec: 60,
          source: 'inside your Magenta flat rate',
          extras: [],
        },
        flatRate: MAGENTA_FLAT,
      };
    }
    const missing = carrier.missing();
    if (missing) {
      return {
        softphone,
        carrierName: carrier.name,
        balance: {
          amount: null,
          currency: 'USD',
          fetchedAt: new Date().toISOString(),
          source: carrier.name,
          error: missing,
        },
        lastCharge: null,
        lastChargeError: missing,
        rate: null,
      };
    }
    const [balance, lastCharge, rate] = await Promise.allSettled([
      this.cached(`${softphone}:balance`, TTL.balance, async () => ({
        ...(await carrier.balance()),
        fetchedAt: new Date().toISOString(),
      })),
      this.cached(`${softphone}:last`, TTL.lastCharge, () => carrier.lastCharge()),
      this.cached(`${softphone}:rate:${to ?? ''}:${from ?? ''}`, TTL.rate, () =>
        carrier.rate(to, from),
      ),
    ]);
    return {
      softphone,
      carrierName: carrier.name,
      balance:
        balance.status === 'fulfilled'
          ? { ...balance.value, error: null }
          : {
              amount: null,
              currency: 'USD',
              fetchedAt: new Date().toISOString(),
              source: carrier.name,
              error: (balance.reason as Error).message,
            },
      lastCharge: lastCharge.status === 'fulfilled' ? lastCharge.value : null,
      lastChargeError:
        lastCharge.status === 'rejected' ? (lastCharge.reason as Error).message : null,
      rate: rate.status === 'fulfilled' ? rate.value : null,
    };
  }

  mathHouse(softphone: CostSoftphone, refresh = false): Promise<MathHouseDto> {
    return this.cached(
      `${softphone}:math-house`,
      TTL.mathHouse,
      () => this.build(softphone),
      refresh,
    );
  }

  private async build(softphone: CostSoftphone): Promise<MathHouseDto> {
    const to = new Date();
    const from = new Date(to.getTime() - WINDOW_DAYS * 86_400_000);
    const sections: MathHouseSectionDto[] = [];
    const notes: string[] = [];
    let details: MathHouseDto['details'] = [];
    let detailsOmitted = 0;
    const days = new Map<string, { amount: number; currency: string }[]>();

    const carrier = this.carriers[softphone];
    if (carrier) {
      const missing = carrier.missing();
      try {
        if (missing) throw new Error(missing);
        const w = await carrier.window(from, to);
        sections.push({
          title: carrier.name,
          source: w.source,
          lines: w.lines,
          totals: totals(w.lines),
          error: null,
        });
        details = w.details;
        detailsOmitted = w.detailsOmitted;
        for (const d of w.days) days.set(d.day, [{ amount: d.amount, currency: w.currency }]);
        notes.push(...w.notes);
      } catch (err) {
        this.logger.warn(`Math House ${softphone}: ${(err as Error).message}`);
        sections.push({
          title: carrier.name,
          source: carrier.name,
          lines: [],
          totals: [],
          error: (err as Error).message,
        });
      }
    } else {
      sections.push({
        title: 'Magenta',
        source: 'Magenta flat-rate plan',
        lines: [],
        totals: [],
        error: null,
      });
      notes.push(MAGENTA_FLAT);
    }

    const servers = serverLines(softphone, from, to);
    if (servers.length) {
      sections.push({
        title: 'Servers',
        source: 'Hetzner and Fly.io list prices, prorated by the hour',
        lines: servers,
        totals: totals(servers),
        error: null,
      });
      // Servers run every hour of every day: spread evenly over the window's days.
      const perDay = totals(servers).map((t) => ({
        currency: t.currency,
        amount: t.amount / WINDOW_DAYS,
      }));
      for (const [day, list] of days.size ? days : new Map([[to.toISOString().slice(0, 10), []]])) {
        days.set(day, [...list, ...perDay]);
      }
      notes.push(
        'Servers count for a softphone when its calls go through them; a shared server is split evenly between the softphones that use it.',
        "Fly.io's Free plan includes $5 of usage a month once a card is on file, so a Fly bill can be lower than the list price shown.",
      );
    }

    const all = sections.flatMap((s) => s.totals);
    return {
      softphone,
      from: from.toISOString(),
      to: to.toISOString(),
      generatedAt: new Date().toISOString(),
      sections,
      totals: totals(all),
      days: [...days]
        .sort(([a], [b]) => b.localeCompare(a))
        .map(([day, list]) => ({
          day,
          totals: totals(list).map((t) => ({ ...t, amount: exact(t.amount) })),
        })),
      details,
      detailsOmitted,
      notes,
    };
  }
}
