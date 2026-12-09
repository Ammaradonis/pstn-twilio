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
 * BulkVS: the balance from /accountDetail, call records from /voice and text
 * records from /mdr. Both record endpoints take Unix-second ranges of at most 31
 * days and answer "no records" with HTTP 404 (code 6404 / 6604).
 */

interface BulkvsCall {
  callStart: string;
  durationSecs: string;
  callSource: string;
  callDestination: string;
  callID: string;
  perMinute: string;
  amount: string;
  callType: string;
}

interface BulkvsMessage {
  type: string;
  timestamp: string;
  direction: string;
  source: string;
  destination: string;
  RefID: string;
  amount: string;
  fragmentCount: string;
}

const BASE = 'https://portal.bulkvs.com/api/v1.0';

type Get = (name: string) => string | undefined;

/** BulkVS times are "2021-08-02 10:37:10" in UTC. */
function bulkvsTime(value: string): string {
  const t = new Date(/Z|[+-]\d\d:?\d\d$/.test(value) ? value : `${value.replace(' ', 'T')}Z`);
  return Number.isNaN(t.getTime()) ? new Date(0).toISOString() : t.toISOString();
}

export class BulkvsCosts implements CarrierCosts {
  readonly softphone = 'bulkvs' as const;
  readonly name = 'BulkVS';

  constructor(private readonly env: Get) {}

  private get auth(): [string, string] {
    return [
      this.env('BULKVS_API_USERNAME') ?? '',
      this.env('BULKVS_API_KEY') ?? this.env('BULKVS_PRIMARY_TOKEN') ?? '',
    ];
  }

  missing(): string | null {
    const [user, key] = this.auth;
    if (!user) return 'BULKVS_API_USERNAME is not set on this server.';
    if (!key) return 'BULKVS_API_KEY is not set on this server.';
    return null;
  }

  async balance(): Promise<CarrierBalance> {
    const d = await fetchJson<Record<string, Record<string, string>>>(
      'BulkVS',
      `${BASE}/accountDetail`,
      {
        basic: this.auth,
      },
    );
    const amount = Number(d['Balance Related']?.Balance);
    if (!Number.isFinite(amount)) throw new CarrierError('BulkVS returned no balance.');
    return { amount, currency: 'USD', source: 'BulkVS account detail' };
  }

  /** Records of one kind between two times; none is an empty list, not an error. */
  private async records<T>(kind: 'voice' | 'mdr', from: Date, to: Date): Promise<T[]> {
    const start = Math.floor(from.getTime() / 1000);
    const end = Math.floor(to.getTime() / 1000);
    try {
      const rows = await fetchJson<T[]>(
        'BulkVS',
        `${BASE}/${kind}?Type=all&Start=${start}&End=${end}`,
        {
          basic: this.auth,
        },
      );
      return Array.isArray(rows) ? rows : [];
    } catch (err) {
      if (err instanceof CarrierError && err.status === 404 && /no records/i.test(err.message))
        return [];
      throw err;
    }
  }

  async window(from: Date, to: Date): Promise<CarrierWindow> {
    // The API refuses ranges over 31 days.
    const start = new Date(Math.max(from.getTime(), to.getTime() - 31 * 86_400_000 + 1000));
    const [calls, texts] = await Promise.all([
      this.records<BulkvsCall>('voice', start, to),
      this.records<BulkvsMessage>('mdr', start, to),
    ]);

    const lines: CostLineDto[] = [];
    const byType = new Map<string, { seconds: number; amount: number; count: number }>();
    for (const c of calls) {
      const key = (c.callType || 'call').toLowerCase();
      const t = byType.get(key) ?? { seconds: 0, amount: 0, count: 0 };
      t.seconds += Number(c.durationSecs || 0);
      t.amount += cost(c.amount) ?? 0;
      t.count += 1;
      byType.set(key, t);
    }
    for (const [type, t] of byType) {
      lines.push(
        line({
          label: `${type[0].toUpperCase()}${type.slice(1)} call minutes (${plural(t.count, 'call')})`,
          quantity: exact(t.seconds / 60),
          unit: 'min',
          amount: t.amount,
          currency: 'USD',
        }),
      );
    }
    const byDirection = new Map<string, { fragments: number; amount: number; count: number }>();
    for (const m of texts) {
      const key = (m.direction || 'text').toLowerCase();
      const t = byDirection.get(key) ?? { fragments: 0, amount: 0, count: 0 };
      t.fragments += Number(m.fragmentCount || 1);
      t.amount += cost(m.amount) ?? 0;
      t.count += 1;
      byDirection.set(key, t);
    }
    for (const [direction, t] of byDirection) {
      lines.push(
        line({
          label: `${direction[0].toUpperCase()}${direction.slice(1)} text segments (${plural(t.count, 'text')})`,
          quantity: t.fragments,
          unit: 'segments',
          amount: t.amount,
          currency: 'USD',
        }),
      );
    }

    const days = emptyDays(from, to);
    const details: MathHouseDetailDto[] = [];
    for (const c of calls) {
      const at = bulkvsTime(c.callStart);
      const amount = cost(c.amount) ?? 0;
      days.set(utcDay(at), exact((days.get(utcDay(at)) ?? 0) + amount));
      const l = this.callLine(c);
      details.push({ at, ...l });
    }
    for (const m of texts) {
      const at = bulkvsTime(m.timestamp);
      const amount = cost(m.amount) ?? 0;
      days.set(utcDay(at), exact((days.get(utcDay(at)) ?? 0) + amount));
      const l = this.textLine([m]);
      details.push({ at, ...l });
    }
    details.sort((a, b) => b.at.localeCompare(a.at));
    return {
      lines,
      details: details.slice(0, DETAILS_LIMIT),
      detailsOmitted: Math.max(0, details.length - DETAILS_LIMIT),
      days: [...days].map(([day, amount]) => ({ day, amount })),
      currency: 'USD',
      source: 'BulkVS call records (/voice) and text records (/mdr)',
      notes: [
        "BulkVS's API has no number-rental charges; those are on the BulkVS invoice.",
        ...(start.getTime() > from.getTime() ? ['BulkVS keeps at most 31 days per request.'] : []),
      ],
    };
  }

  private callLine(c: BulkvsCall): CostLineDto {
    const seconds = Number(c.durationSecs || 0);
    const perMinute = cost(c.perMinute);
    const amount = cost(c.amount) ?? 0;
    const inbound = /inbound/i.test(c.callType);
    return line({
      label: `${inbound ? 'Inbound call from' : 'Call to'} ${shortNumber(`+${(inbound ? c.callSource : c.callDestination).replace(/^\+/, '')}`)} (${seconds} s)`,
      quantity: exact(seconds / 60),
      unit: 'min',
      amount,
      currency: 'USD',
      unitPrice: perMinute,
    });
  }

  private textLine(batch: BulkvsMessage[]): CostLineDto {
    const fragments = batch.reduce((n, m) => n + Number(m.fragmentCount || 1), 0);
    const inbound = /in/i.test(batch[0].direction);
    return line({
      label:
        batch.length === 1
          ? `${inbound ? 'Inbound' : 'Outbound'} text ${inbound ? 'from' : 'to'} ${shortNumber(`+${(inbound ? batch[0].source : batch[0].destination).replace(/^\+/, '')}`)}`
          : `${batch.length} ${inbound ? 'inbound' : 'outbound'} texts`,
      quantity: fragments,
      unit: 'segments',
      amount: batch.reduce((s, m) => s + (cost(m.amount) ?? 0), 0),
      currency: 'USD',
    });
  }

  async lastCharge(): Promise<CostChargeBundleDto | null> {
    const to = new Date();
    const from = new Date(to.getTime() - 7 * 86_400_000);
    const [calls, texts] = await Promise.all([
      this.records<BulkvsCall>('voice', from, to),
      this.records<BulkvsMessage>('mdr', from, to),
    ]);
    const call = newest(calls, (c) => bulkvsTime(c.callStart));
    const text = newest(texts, (m) => bulkvsTime(m.timestamp));
    if (!call && !text) return null;
    const callAt = call ? new Date(bulkvsTime(call.callStart)).getTime() : -Infinity;
    const textAt = text ? new Date(bulkvsTime(text.timestamp)).getTime() : -Infinity;
    if (callAt >= textAt && call) {
      const l = this.callLine(call);
      return {
        at: bulkvsTime(call.callStart),
        title: l.label,
        lines: [l],
        total: l.amount,
        currency: 'USD',
        pending: false,
      };
    }
    const batch = texts.filter(
      (m) =>
        m.direction === text!.direction &&
        textAt - new Date(bulkvsTime(m.timestamp)).getTime() <= 60_000,
    );
    const l = this.textLine(batch);
    return {
      at: bulkvsTime(text!.timestamp),
      title: l.label,
      lines: [l],
      total: l.amount,
      currency: 'USD',
      pending: false,
    };
  }

  async rate(to?: string): Promise<CostRateDto | null> {
    const end = new Date();
    const calls = await this.records<BulkvsCall>(
      'voice',
      new Date(end.getTime() - 30 * 86_400_000),
      end,
    );
    const outbound = calls.filter((c) => !/inbound/i.test(c.callType) && cost(c.perMinute));
    const last = rateSource(
      outbound,
      to,
      (c) => c.callDestination,
      (c) => bulkvsTime(c.callStart),
    );
    if (!last) return null;
    const perMinute = cost(last.perMinute)!;
    const seconds = Number(last.durationSecs || 0);
    const billed = perMinute ? Math.round(((cost(last.amount) ?? 0) / perMinute) * 60) : seconds;
    const step = inferIncrement(seconds, billed);
    return {
      perMinute,
      currency: 'USD',
      incrementSec: step,
      source: `your last BulkVS call to ${shortNumber(`+${last.callDestination.replace(/^\+/, '')}`)}`,
      extras: [],
    };
  }
}
