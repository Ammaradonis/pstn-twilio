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
 * Telnyx: /v2/balance and the detail records. Voice records ("sip-trunking") are
 * filtered by `started_at`; messaging records take the relative `date_range`.
 * Each record carries its own `cost`, `rate` and billed seconds.
 */

interface TelnyxRecord {
  record_type?: string;
  started_at?: string;
  finished_at?: string;
  created_at?: string;
  sent_at?: string;
  completed_at?: string;
  direction?: string;
  cli?: string;
  cld?: string;
  from?: string;
  to?: string;
  call_sec?: number | string;
  billed_sec?: number | string;
  rate?: string;
  cost?: string;
  currency?: string;
  parts?: number | string;
}

interface TelnyxPage {
  data?: TelnyxRecord[];
  meta?: { total_pages?: number };
}

type Get = (name: string) => string | undefined;

const BASE = 'https://api.telnyx.com/v2';

function when(r: TelnyxRecord): string {
  const v = r.started_at ?? r.sent_at ?? r.created_at ?? r.completed_at;
  const t = v ? new Date(v) : new Date(0);
  return Number.isNaN(t.getTime()) ? new Date(0).toISOString() : t.toISOString();
}

function isVoice(r: TelnyxRecord): boolean {
  return r.billed_sec !== undefined || r.call_sec !== undefined;
}

export class TelnyxCosts implements CarrierCosts {
  readonly softphone = 'telnyx' as const;
  readonly name = 'Telnyx';

  constructor(private readonly env: Get) {}

  missing(): string | null {
    return this.env('TELNYX_API_KEY') ? null : 'TELNYX_API_KEY is not set on this server.';
  }

  private get<T>(path: string): Promise<T> {
    return fetchJson<T>('Telnyx', `${BASE}${path}`, { bearer: this.env('TELNYX_API_KEY') });
  }

  async balance(): Promise<CarrierBalance> {
    const b = await this.get<{
      data?: { balance?: string; available_credit?: string; currency?: string };
    }>('/balance');
    const amount = Number(b.data?.balance ?? b.data?.available_credit);
    if (!Number.isFinite(amount)) throw new CarrierError('Telnyx returned no balance.');
    return {
      amount,
      currency: (b.data?.currency ?? 'USD').toUpperCase(),
      source: 'Telnyx balance API',
    };
  }

  /** Detail records of one type, every page (at most 20 of 250). */
  private async records(type: 'sip-trunking' | 'messaging', since: Date): Promise<TelnyxRecord[]> {
    const filter =
      type === 'sip-trunking'
        ? `filter[started_at][gte]=${encodeURIComponent(since.toISOString().replace(/\.\d{3}Z$/, 'Z'))}`
        : 'filter[date_range]=last_30_days';
    const out: TelnyxRecord[] = [];
    for (let page = 1; page <= 20; page++) {
      const res = await this.get<TelnyxPage>(
        `/detail_records?filter[record_type]=${type}&${filter}&page[size]=250&page[number]=${page}`,
      );
      out.push(...(res.data ?? []));
      if (page >= (res.meta?.total_pages ?? 1)) break;
    }
    return out.filter((r) => new Date(when(r)).getTime() >= since.getTime());
  }

  private recordLine(r: TelnyxRecord): CostLineDto {
    const currency = (r.currency ?? 'USD').toUpperCase();
    const amount = cost(r.cost) ?? 0;
    const inbound = (r.direction ?? '').toLowerCase() === 'inbound';
    if (isVoice(r)) {
      const callSec = Number(r.call_sec ?? 0);
      const billedSec = Number(r.billed_sec ?? callSec);
      return line({
        label: `${inbound ? 'Call from' : 'Call to'} ${shortNumber(`+${(inbound ? r.cli : r.cld)?.replace(/^\+/, '') ?? ''}`)} (${callSec} s talked, ${billedSec} s billed)`,
        quantity: exact(billedSec / 60),
        unit: 'min',
        amount,
        currency,
        unitPrice: cost(r.rate),
      });
    }
    const parts = Number(r.parts ?? 1) || 1;
    return line({
      label: `${inbound ? 'Inbound text from' : 'Text to'} ${shortNumber(inbound ? (r.cli ?? r.from) : (r.cld ?? r.to))}`,
      quantity: parts,
      unit: 'segments',
      amount,
      currency,
      unitPrice: cost(r.rate),
    });
  }

  async window(from: Date, to: Date): Promise<CarrierWindow> {
    const [voice, messaging] = await Promise.all([
      this.records('sip-trunking', from),
      this.records('messaging', from),
    ]);
    const all = [...voice, ...messaging].filter((r) => new Date(when(r)).getTime() <= to.getTime());
    const groups = new Map<
      string,
      { qty: number; amount: number; count: number; unit: string; currency: string }
    >();
    for (const r of all) {
      const inbound = (r.direction ?? '').toLowerCase() === 'inbound';
      const voiceRec = isVoice(r);
      const key = `${inbound ? 'Inbound' : 'Outbound'} ${voiceRec ? 'call minutes (billed)' : 'text segments'}`;
      const g = groups.get(key) ?? {
        qty: 0,
        amount: 0,
        count: 0,
        unit: voiceRec ? 'min' : 'segments',
        currency: (r.currency ?? 'USD').toUpperCase(),
      };
      g.qty += voiceRec ? Number(r.billed_sec ?? r.call_sec ?? 0) / 60 : Number(r.parts ?? 1) || 1;
      g.amount += cost(r.cost) ?? 0;
      g.count += 1;
      groups.set(key, g);
    }
    const lines = [...groups].map(([label, g]) =>
      line({
        label: `${label} (${plural(g.count, g.unit === 'min' ? 'call' : 'text')})`,
        quantity: exact(g.qty),
        unit: g.unit,
        amount: g.amount,
        currency: g.currency,
      }),
    );
    const days = emptyDays(from, to);
    const details: MathHouseDetailDto[] = all
      .map((r) => {
        const at = when(r);
        days.set(utcDay(at), exact((days.get(utcDay(at)) ?? 0) + (cost(r.cost) ?? 0)));
        return { at, ...this.recordLine(r) };
      })
      .sort((a, b) => b.at.localeCompare(a.at));
    return {
      lines,
      details: details.slice(0, DETAILS_LIMIT),
      detailsOmitted: Math.max(0, details.length - DETAILS_LIMIT),
      days: [...days].map(([day, amount]) => ({ day, amount })),
      currency: lines[0]?.currency ?? 'USD',
      source: 'Telnyx detail records (voice and messaging)',
      notes: [
        'Telnyx bills calls in steps (for example a whole first minute), so billed seconds can exceed talk time.',
      ],
    };
  }

  async lastCharge(): Promise<CostChargeBundleDto | null> {
    const since = new Date(Date.now() - 30 * 86_400_000);
    const [voice, messaging] = await Promise.all([
      this.records('sip-trunking', since),
      this.records('messaging', since),
    ]);
    const last = newest([...voice, ...messaging], when);
    if (!last) return null;
    const l = this.recordLine(last);
    return {
      at: when(last),
      title: l.label,
      lines: [l],
      total: l.amount,
      currency: l.currency,
      pending: false,
    };
  }

  async rate(to?: string): Promise<CostRateDto | null> {
    const voice = await this.records('sip-trunking', new Date(Date.now() - 30 * 86_400_000));
    const billed = voice.filter(
      (r) => (r.direction ?? 'outbound').toLowerCase() !== 'inbound' && cost(r.rate),
    );
    const last = rateSource(billed, to, (r) => r.cld ?? '', when);
    if (!last) return null;
    return {
      perMinute: cost(last.rate)!,
      currency: (last.currency ?? 'USD').toUpperCase(),
      incrementSec: inferIncrement(Number(last.call_sec ?? 0), Number(last.billed_sec ?? 0)),
      source: `your last Telnyx call to ${shortNumber(`+${(last.cld ?? '').replace(/^\+/, '')}`)}`,
      extras: [],
    };
  }
}
