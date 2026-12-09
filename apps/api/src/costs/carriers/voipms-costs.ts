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
 * VoIP.ms: getBalance and getCDR on the REST API (`rest.php`). VoIP.ms answers
 * HTTP 200 with a `status` word; anything but "success" is a refusal, except
 * "no_cdr", which means no calls. It refuses addresses missing from the API
 * allow-list with "ip_not_enabled". Field names are read defensively: the docs
 * spell them `seconds`, `rate` and `total`.
 */

interface VoipmsCdr {
  date?: string;
  callerid?: string;
  destination?: string;
  description?: string;
  disposition?: string;
  seconds?: string;
  duration?: string;
  rate?: string;
  total?: string;
  uniqueid?: string;
}

type Get = (name: string) => string | undefined;

const REFUSALS: Record<string, string> = {
  ip_not_enabled:
    "VoIP.ms refused this server's address: add it under Main Menu → SOAP and REST/JSON API in the VoIP.ms portal.",
  invalid_credentials: 'VoIP.ms refused the API username or password.',
  missing_credentials: 'VoIP.ms says the API credentials are missing.',
  api_not_enabled: 'The VoIP.ms API is not enabled for this account.',
};

/** VoIP.ms dates are "2026-12-09 14:03:12" in the timezone asked for (UTC here). */
function voipmsTime(value?: string): string {
  if (!value) return new Date(0).toISOString();
  const t = new Date(`${value.replace(' ', 'T')}Z`);
  return Number.isNaN(t.getTime()) ? new Date(0).toISOString() : t.toISOString();
}

function seconds(c: VoipmsCdr): number {
  if (c.seconds !== undefined) return Number(c.seconds) || 0;
  const [h = 0, m = 0, s = 0] = (c.duration ?? '').split(':').map(Number);
  return h * 3600 + m * 60 + s;
}

export class VoipmsCosts implements CarrierCosts {
  readonly softphone = 'voipms' as const;
  readonly name = 'VoIP.ms';

  constructor(private readonly env: Get) {}

  missing(): string | null {
    if (!this.env('VOIP_MS_API_USERNAME')) return 'VOIP_MS_API_USERNAME is not set on this server.';
    if (!this.env('VOIP_MS_API_PASSWORD')) return 'VOIP_MS_API_PASSWORD is not set on this server.';
    return null;
  }

  private async call<T extends { status?: string }>(
    method: string,
    params: Record<string, string> = {},
  ): Promise<T> {
    const base = this.env('VOIP_MS_API_BASE_URL') ?? 'https://voip.ms/api/v1/rest.php';
    const query = new URLSearchParams({
      api_username: this.env('VOIP_MS_API_USERNAME') ?? '',
      api_password: this.env('VOIP_MS_API_PASSWORD') ?? '',
      method,
      ...params,
    });
    const body = await fetchJson<T>('VoIP.ms', `${base}?${query}`);
    const status = body?.status ?? 'no status';
    if (status !== 'success' && status !== 'no_cdr') {
      throw new CarrierError(REFUSALS[status] ?? `VoIP.ms refused: ${status}.`);
    }
    return body;
  }

  async balance(): Promise<CarrierBalance> {
    const b = await this.call<{ status: string; balance?: { current_balance?: string } }>(
      'getBalance',
    );
    const amount = Number(b.balance?.current_balance);
    if (!Number.isFinite(amount)) throw new CarrierError('VoIP.ms returned no balance.');
    return { amount, currency: 'USD', source: 'VoIP.ms getBalance' };
  }

  private async cdr(from: Date, to: Date): Promise<VoipmsCdr[]> {
    const res = await this.call<{ status: string; cdr?: VoipmsCdr[] }>('getCDR', {
      date_from: utcDay(from),
      date_to: utcDay(to),
      timezone: '0',
      answered: '1',
      noanswer: '1',
      busy: '1',
      failed: '1',
      calltype: 'all',
      callbilling: 'all',
      account: 'all',
    });
    return res.status === 'no_cdr' ? [] : (res.cdr ?? []);
  }

  private callLine(c: VoipmsCdr): CostLineDto {
    const secs = seconds(c);
    const inbound = /inbound/i.test(c.description ?? '');
    return line({
      label: `${inbound ? 'Inbound call' : `Call to ${shortNumber(c.destination ? `+${c.destination.replace(/^\+/, '')}` : null)}`} (${secs} s${c.disposition ? `, ${c.disposition.toLowerCase()}` : ''})`,
      quantity: exact(secs / 60),
      unit: 'min',
      amount: cost(c.total) ?? 0,
      currency: 'USD',
      unitPrice: cost(c.rate),
    });
  }

  async window(from: Date, to: Date): Promise<CarrierWindow> {
    const calls = await this.cdr(from, to);
    const inbound = calls.filter((c) => /inbound/i.test(c.description ?? ''));
    const outbound = calls.filter((c) => !/inbound/i.test(c.description ?? ''));
    const lines: CostLineDto[] = [];
    for (const [label, group] of [
      ['Outbound call minutes', outbound],
      ['Inbound call minutes', inbound],
    ] as const) {
      if (!group.length) continue;
      lines.push(
        line({
          label: `${label} (${plural(group.length, 'call')})`,
          quantity: exact(group.reduce((s, c) => s + seconds(c), 0) / 60),
          unit: 'min',
          amount: group.reduce((s, c) => s + (cost(c.total) ?? 0), 0),
          currency: 'USD',
        }),
      );
    }
    const days = emptyDays(from, to);
    const details: MathHouseDetailDto[] = calls
      .map((c) => {
        const at = voipmsTime(c.date);
        days.set(utcDay(at), exact((days.get(utcDay(at)) ?? 0) + (cost(c.total) ?? 0)));
        return { at, ...this.callLine(c) };
      })
      .sort((a, b) => b.at.localeCompare(a.at));
    return {
      lines,
      details: details.slice(0, DETAILS_LIMIT),
      detailsOmitted: Math.max(0, details.length - DETAILS_LIMIT),
      days: [...days].map(([day, amount]) => ({ day, amount })),
      currency: 'USD',
      source: 'VoIP.ms call records (getCDR)',
      notes: [
        "VoIP.ms's call records hold calls only: text messages and number fees are on its Transaction History.",
      ],
    };
  }

  async lastCharge(): Promise<CostChargeBundleDto | null> {
    const to = new Date();
    const calls = await this.cdr(new Date(to.getTime() - 7 * 86_400_000), to);
    const last = newest(calls, (c) => voipmsTime(c.date));
    if (!last) return null;
    const l = this.callLine(last);
    return {
      at: voipmsTime(last.date),
      title: l.label,
      lines: [l],
      total: l.amount,
      currency: 'USD',
      pending: false,
    };
  }

  async rate(to?: string): Promise<CostRateDto | null> {
    const end = new Date();
    const calls = await this.cdr(new Date(end.getTime() - 30 * 86_400_000), end);
    const billed = calls.filter((c) => !/inbound/i.test(c.description ?? '') && cost(c.rate));
    const last = rateSource(
      billed,
      to,
      (c) => c.destination ?? '',
      (c) => voipmsTime(c.date),
    );
    if (!last) return null;
    const perMinute = cost(last.rate)!;
    const secs = seconds(last);
    return {
      perMinute,
      currency: 'USD',
      incrementSec: inferIncrement(secs, Math.round(((cost(last.total) ?? 0) / perMinute) * 60)),
      source: `your last VoIP.ms call to ${shortNumber(last.destination ? `+${last.destination}` : null)}`,
      extras: [],
    };
  }
}
