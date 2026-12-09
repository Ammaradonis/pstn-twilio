import type {
  CostChargeBundleDto,
  CostLineDto,
  CostRateDto,
  MathHouseDetailDto,
} from '@pstn-twilio/shared';

import { CarrierError, fetchJson } from '../http';
import { cost, exact, inferIncrement, line, plural } from '../money';

import type { CarrierBalance, CarrierCosts, CarrierWindow } from './carrier';
import { DETAILS_LIMIT, emptyDays, newest, rateSource, shortNumber, utcDay } from './carrier';

/**
 * SignalWire: voice and message logs carry the exact charge of each call and text
 * (`charge`, in dollars, itemised in `charge_details`). The space balance accepts
 * only a Personal Access Token (Basic auth, empty username); a project token is
 * refused, so the balance needs SIGNALWIRE_PAT.
 */

interface SwLog {
  id: string;
  from: string;
  to: string;
  direction: string;
  status: string;
  duration?: number;
  duration_ms?: number;
  billing_ms?: number;
  number_of_segments?: number;
  kind?: string;
  type?: string;
  charge: number | null;
  charge_details?: { description: string; charge: number }[];
  created_at: string;
}

interface SwPage {
  data: SwLog[];
  links?: { next?: string | null };
}

type Get = (name: string) => string | undefined;

/** Calls have billing fields (null when unanswered); texts don't. */
function isCall(l: SwLog): boolean {
  return 'billing_ms' in l || 'duration_ms' in l;
}

/** A name for a log SignalWire didn't itemise (usually a free leg). */
function legName(l: SwLog): string {
  if (l.type === 'relay_sip_call') return 'SIP legs from your FreeSWITCH server into SignalWire';
  if (l.type === 'relay_pstn_call') return 'Phone-network call legs';
  return isCall(l) ? 'Other call legs' : 'Text messages';
}

export class SignalwireCosts implements CarrierCosts {
  readonly softphone = 'signalwire' as const;
  readonly name = 'SignalWire';

  constructor(private readonly env: Get) {}

  private get host(): string {
    const space = (this.env('SIGNALWIRE_SPACE') ?? '')
      .replace(/^https?:\/\//, '')
      .replace(/\/.*$/, '');
    return space.includes('.') ? space : `${space}.signalwire.com`;
  }

  private get pat(): string | undefined {
    return this.env('SIGNALWIRE_PAT') ?? this.env('SIGNALWIRE_PERSONAL_ACCESS_TOKEN');
  }

  missing(): string | null {
    for (const name of ['SIGNALWIRE_SPACE', 'SIGNALWIRE_PROJECT_ID', 'SIGNALWIRE_API_TOKEN']) {
      if (!this.env(name)) return `${name} is not set on this server.`;
    }
    return null;
  }

  private get(path: string): Promise<SwPage> {
    const url = path.startsWith('http') ? path : `https://${this.host}${path}`;
    return fetchJson<SwPage>('SignalWire', url, {
      basic: [this.env('SIGNALWIRE_PROJECT_ID') ?? '', this.env('SIGNALWIRE_API_TOKEN') ?? ''],
    });
  }

  async balance(): Promise<CarrierBalance> {
    if (!this.pat) {
      throw new CarrierError(
        "SignalWire's balance needs a Personal Access Token (the project token is refused there). Create one in the SignalWire dashboard and set SIGNALWIRE_PAT on the cost server.",
      );
    }
    const b = await fetchJson<{
      current_balance?: number | string;
      balance_in_microdollars?: number;
    }>('SignalWire', `https://${this.host}/api/space/balance`, { basic: ['', this.pat] });
    const amount =
      b.balance_in_microdollars !== undefined
        ? b.balance_in_microdollars / 1e6
        : Number(b.current_balance);
    if (!Number.isFinite(amount)) throw new CarrierError('SignalWire returned no balance.');
    return { amount, currency: 'USD', source: 'SignalWire space balance' };
  }

  /** Every log of one kind since a day, following `links.next` (at most 10 pages of 1000). */
  private async logs(kind: 'voice' | 'messaging', since: Date): Promise<SwLog[]> {
    const out: SwLog[] = [];
    let next: string | null = `/api/${kind}/logs?created_after=${utcDay(since)}&page_size=1000`;
    for (let page = 0; next && page < 10; page++) {
      const res: SwPage = await this.get(next);
      out.push(...(res.data ?? []));
      next = res.links?.next ?? null;
    }
    return out.filter((l) => new Date(l.created_at).getTime() >= since.getTime());
  }

  async window(from: Date, to: Date): Promise<CarrierWindow> {
    const [voice, messages] = await Promise.all([
      this.logs('voice', from),
      this.logs('messaging', from),
    ]);
    const all = [...voice, ...messages].filter(
      (l) => new Date(l.created_at).getTime() <= to.getTime(),
    );

    // SignalWire's own itemisation: one line per charge description.
    const items = new Map<
      string,
      { amount: number; minutes: number; segments: number; count: number; calls: number }
    >();
    for (const l of all) {
      const parts = l.charge_details?.length
        ? l.charge_details
        : [{ description: legName(l), charge: Number(l.charge ?? 0) }];
      for (const p of parts) {
        const t = items.get(p.description) ?? {
          amount: 0,
          minutes: 0,
          segments: 0,
          count: 0,
          calls: 0,
        };
        t.amount += Math.abs(Number(p.charge) || 0);
        t.minutes += (l.billing_ms ?? 0) / 60_000;
        t.calls += isCall(l) ? 1 : 0;
        t.segments += l.number_of_segments ?? 0;
        t.count += 1;
        items.set(p.description, t);
      }
    }
    const lines: CostLineDto[] = [...items].map(([label, t]) =>
      t.calls > 0
        ? line({
            label: `${label} (${plural(t.count, 'call')})`,
            quantity: exact(t.minutes),
            unit: 'min',
            amount: t.amount,
            currency: 'USD',
            ...(t.amount === 0 ? { note: 'SignalWire charges nothing for these.' } : {}),
          })
        : t.segments > 0
          ? line({
              label: `${label} (${plural(t.count, 'text')})`,
              quantity: t.segments,
              unit: 'segments',
              amount: t.amount,
              currency: 'USD',
            })
          : line({ label, quantity: t.count, unit: 'items', amount: t.amount, currency: 'USD' }),
    );

    const days = emptyDays(from, to);
    const details: MathHouseDetailDto[] = all
      .filter((l) => cost(l.charge) !== null)
      .map((l) => {
        const at = new Date(l.created_at).toISOString();
        days.set(utcDay(at), exact((days.get(utcDay(at)) ?? 0) + (cost(l.charge) ?? 0)));
        return { at, ...this.logLine(l) };
      })
      .sort((a, b) => b.at.localeCompare(a.at));
    return {
      lines,
      details: details.slice(0, DETAILS_LIMIT),
      detailsOmitted: Math.max(0, details.length - DETAILS_LIMIT),
      days: [...days].map(([day, amount]) => ({ day, amount })),
      currency: 'USD',
      source: 'SignalWire voice and message logs (their charge and charge_details)',
      notes: ['SignalWire bills the answered time of a call (billing_ms), not the ringing.'],
    };
  }

  private logLine(l: SwLog): CostLineDto {
    const amount = cost(l.charge) ?? 0;
    if (isCall(l)) {
      const billingMs = l.billing_ms ?? 0;
      const minutes = exact(billingMs / 60_000);
      const inbound = l.direction === 'inbound';
      return line({
        label: `${inbound ? 'Call from' : 'Call to'} ${shortNumber(inbound ? l.from : l.to)} (${Math.round(billingMs / 1000)} s billed)`,
        quantity: minutes,
        unit: 'min',
        amount,
        currency: 'USD',
      });
    }
    const inbound = l.direction === 'inbound';
    return line({
      label: `${inbound ? 'Inbound text from' : 'Text to'} ${shortNumber(inbound ? l.from : l.to)}`,
      quantity: l.number_of_segments ?? 1,
      unit: 'segments',
      amount,
      currency: 'USD',
    });
  }

  async lastCharge(): Promise<CostChargeBundleDto | null> {
    const since = new Date(Date.now() - 30 * 86_400_000);
    const [voice, messages] = await Promise.all([
      this.get(`/api/voice/logs?created_after=${utcDay(since)}&page_size=20`),
      this.get(`/api/messaging/logs?created_after=${utcDay(since)}&page_size=20`),
    ]);
    const last = newest([...(voice.data ?? []), ...(messages.data ?? [])], (l) => l.created_at);
    if (!last) return null;
    const lines = last.charge_details?.length
      ? last.charge_details.map((d) =>
          line({
            label: d.description,
            quantity: null,
            unit: null,
            amount: Math.abs(d.charge),
            currency: 'USD',
          }),
        )
      : [this.logLine(last)];
    const head = this.logLine(last);
    return {
      at: new Date(last.created_at).toISOString(),
      title: head.label,
      lines: last.charge_details?.length
        ? [{ ...lines[0], math: head.math }, ...lines.slice(1)]
        : lines,
      total: cost(last.charge) ?? 0,
      currency: 'USD',
      pending: last.charge === null,
    };
  }

  async rate(to?: string): Promise<CostRateDto | null> {
    const since = new Date(Date.now() - 30 * 86_400_000);
    const voice = await this.logs('voice', since);
    const billed = voice.filter(
      (l) => l.direction !== 'inbound' && (l.billing_ms ?? 0) > 0 && cost(l.charge),
    );
    const last = rateSource(
      billed,
      to,
      (l) => l.to,
      (l) => l.created_at,
    );
    if (!last) return null;
    const minutes = last.billing_ms! / 60_000;
    return {
      perMinute: exact((cost(last.charge) ?? 0) / minutes),
      currency: 'USD',
      incrementSec: inferIncrement(
        Math.round((last.duration_ms ?? last.billing_ms!) / 1000),
        Math.round(last.billing_ms! / 1000),
      ),
      source: `your last SignalWire call to ${shortNumber(last.to)}`,
      extras: [],
    };
  }
}
