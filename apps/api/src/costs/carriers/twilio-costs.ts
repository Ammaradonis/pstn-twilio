import type {
  CostChargeBundleDto,
  CostLineDto,
  CostRateDto,
  MathHouseDetailDto,
} from '@pstn-twilio/shared';

import { CarrierError, fetchJson } from '../http';
import { cost, exact, line, money } from '../money';

import type { CarrierBalance, CarrierCosts, CarrierWindow } from './carrier';
import { DETAILS_LIMIT, emptyDays, newest, shortNumber, utcDay } from './carrier';

/**
 * Twilio: the Balance API, Usage Records (Twilio's own category totals) for the
 * 30-day math, the Calls/Messages lists for itemised charges, and the Pricing API
 * for the exact rate of the number being called.
 */

interface UsageRecord {
  category: string;
  count: string;
  usage: string;
  usage_unit: string;
  price: string;
  price_unit: string;
}

interface TwilioCall {
  sid: string;
  parent_call_sid: string | null;
  from: string;
  to: string;
  direction: string;
  status: string;
  start_time: string | null;
  date_created: string;
  duration: string | null;
  price: string | null;
  price_unit: string | null;
}

interface TwilioMessage {
  sid: string;
  direction: string;
  to: string;
  from: string;
  date_sent: string | null;
  date_created: string;
  num_segments: string;
  price: string | null;
  price_unit: string | null;
}

/**
 * The categories the 30-day math is itemised by. None contains another, so they
 * never count a cent twice; whatever Twilio's total holds beyond them becomes one
 * "other charges" line, so the lines always add up to Twilio's own total.
 */
const ITEMISED: { category: string; label: string; unit: string }[] = [
  { category: 'calls-outbound', label: 'Outbound call minutes', unit: 'min' },
  { category: 'calls-inbound', label: 'Inbound call minutes', unit: 'min' },
  { category: 'calls-client', label: 'Browser (WebRTC) leg minutes', unit: 'min' },
  { category: 'calls-sip', label: 'SIP call minutes', unit: 'min' },
  { category: 'sms-outbound', label: 'Outbound text segments', unit: 'segments' },
  { category: 'sms-inbound', label: 'Inbound text segments', unit: 'segments' },
  { category: 'sms-messages-carrierfees', label: 'US carrier fees on texts', unit: 'segments' },
  { category: 'failed-message-processing-fee', label: 'Failed-message fees', unit: 'messages' },
  { category: 'mms-outbound', label: 'Outbound picture messages', unit: 'messages' },
  { category: 'mms-inbound', label: 'Inbound picture messages', unit: 'messages' },
  { category: 'phonenumbers-local', label: 'Local number rental', unit: 'numbers' },
  { category: 'phonenumbers-mobile', label: 'Mobile number rental', unit: 'numbers' },
  { category: 'phonenumbers-tollfree', label: 'Toll-free number rental', unit: 'numbers' },
  { category: 'recordings', label: 'Call recording minutes', unit: 'min' },
  { category: 'recordingstorage', label: 'Recording storage', unit: 'recorded min' },
  { category: 'transcriptions', label: 'Transcriptions', unit: 'min' },
  { category: 'voice-insights', label: 'Voice Insights', unit: 'calls' },
  { category: 'lookups', label: 'Number lookups', unit: 'lookups' },
];

/** Totals that contain the itemised categories: never listed as "other". */
const ROLLUPS = new Set(['totalprice', 'calls', 'sms', 'mms', 'phonenumbers', 'channels']);

/** Marks a leg whose price Twilio hasn't posted yet. */
const PENDING = "Twilio hasn't posted this price yet.";

/** Twilio's browser leg rate when 30 days of usage don't show one. */
const CLIENT_LEG_PER_MINUTE = 0.004;

type Get = (name: string) => string | undefined;

export class TwilioCosts implements CarrierCosts {
  readonly softphone = 'twilio' as const;
  readonly name = 'Twilio';
  private usage: { at: number; records: UsageRecord[] } | null = null;

  constructor(private readonly env: Get) {}

  missing(): string | null {
    if (!this.env('TWILIO_ACCOUNT_SID')) return 'TWILIO_ACCOUNT_SID is not set on this server.';
    if (!this.env('TWILIO_AUTH_TOKEN') && !this.env('TWILIO_API_KEY_SECRET'))
      return 'TWILIO_AUTH_TOKEN is not set on this server.';
    return null;
  }

  private get auth(): [string, string] {
    const sid = this.env('TWILIO_ACCOUNT_SID') ?? '';
    const token = this.env('TWILIO_AUTH_TOKEN');
    return token
      ? [sid, token]
      : [this.env('TWILIO_API_KEY_SID') ?? '', this.env('TWILIO_API_KEY_SECRET') ?? ''];
  }

  private api<T>(path: string): Promise<T> {
    const sid = this.env('TWILIO_ACCOUNT_SID') ?? '';
    return fetchJson<T>('Twilio', `https://api.twilio.com/2010-04-01/Accounts/${sid}${path}`, {
      basic: this.auth,
    });
  }

  async balance(): Promise<CarrierBalance> {
    const b = await this.api<{ balance: string; currency: string }>('/Balance.json');
    const amount = Number(b.balance);
    if (!Number.isFinite(amount)) throw new CarrierError('Twilio returned no balance.');
    return { amount, currency: (b.currency || 'USD').toUpperCase(), source: 'Twilio Balance API' };
  }

  // ── the 30-day math ──────────────────────────────────────────────────────

  private async usageRecords(from: Date, to: Date): Promise<UsageRecord[]> {
    const records: UsageRecord[] = [];
    let path: string | null =
      `/Usage/Records.json?StartDate=${utcDay(from)}&EndDate=${utcDay(to)}&PageSize=1000`;
    for (let page = 0; path && page < 5; page++) {
      const res: { usage_records: UsageRecord[]; next_page_uri: string | null } =
        await this.api(path);
      records.push(...res.usage_records);
      path = res.next_page_uri ? res.next_page_uri.replace(/^.*\/Accounts\/[^/]+/, '') : null;
    }
    this.usage = { at: Date.now(), records };
    return records;
  }

  async window(from: Date, to: Date): Promise<CarrierWindow> {
    const records = await this.usageRecords(from, to);
    const byCategory = new Map(records.map((r) => [r.category, r]));
    const currency = (byCategory.get('totalprice')?.price_unit ?? 'usd').toUpperCase();
    const total = Number(byCategory.get('totalprice')?.price ?? 0);

    const lines: CostLineDto[] = [];
    for (const item of ITEMISED) {
      const r = byCategory.get(item.category);
      const amount = Number(r?.price ?? 0);
      if (!r || amount === 0) continue;
      lines.push(
        line({ label: item.label, quantity: Number(r.usage), unit: item.unit, amount, currency }),
      );
    }
    const itemised = exact(lines.reduce((sum, l) => sum + l.amount, 0));
    const rest = exact(total - itemised);
    if (Math.abs(rest) >= 0.000001) {
      const others = records
        .filter(
          (r) =>
            Number(r.price) !== 0 &&
            !ROLLUPS.has(r.category) &&
            !ITEMISED.some(
              (i) => r.category === i.category || r.category.startsWith(`${i.category}-`),
            ),
        )
        .map((r) => `${r.category} ${money(Number(r.price), currency)}`);
      lines.push(
        line({
          label: 'Other Twilio charges',
          quantity: null,
          unit: null,
          amount: rest,
          currency,
          note: `Twilio's total (${money(total, currency)}) minus the lines above.${
            others.length ? ` Twilio's categories: ${others.join(', ')}.` : ''
          }`,
        }),
      );
    }

    const [days, details] = await Promise.all([this.days(from, to), this.details(from)]);
    const itemCount = [
      'calls-outbound',
      'calls-inbound',
      'calls-client',
      'sms-outbound',
      'sms-inbound',
    ]
      .map((c) => Number(byCategory.get(c)?.count ?? 0))
      .reduce((a, b) => a + b, 0);
    return {
      lines,
      details,
      detailsOmitted: Math.max(0, itemCount - details.length),
      days,
      currency,
      source: 'Twilio Usage Records (its own category totals), Calls and Messages',
      notes: [
        'Twilio bills each call leg per started minute: a 61-second call is 2 minutes.',
        'A browser call has two legs: your browser to Twilio (the WebRTC leg) and Twilio to the number you dialled.',
        'This Twilio account also carries the SMS campaign, the AI agent line and the voice app, so their charges are in here too.',
      ],
    };
  }

  private async days(from: Date, to: Date): Promise<{ day: string; amount: number }[]> {
    const res = await this.api<{ usage_records: (UsageRecord & { start_date: string })[] }>(
      `/Usage/Records/Daily.json?Category=totalprice&StartDate=${utcDay(from)}&EndDate=${utcDay(to)}&PageSize=100`,
    );
    const days = emptyDays(from, to);
    for (const r of res.usage_records) {
      days.set(r.start_date, exact(Number(r.price)));
    }
    return [...days].map(([day, amount]) => ({ day, amount }));
  }

  private async details(from: Date): Promise<MathHouseDetailDto[]> {
    const day = utcDay(from);
    const [calls, messages] = await Promise.all([
      this.api<{ calls: TwilioCall[] }>(`/Calls.json?StartTime%3E=${day}&PageSize=200`),
      this.api<{ messages: TwilioMessage[] }>(`/Messages.json?DateSent%3E=${day}&PageSize=200`),
    ]);
    const items = [
      ...calls.calls.filter((c) => cost(c.price) !== null).map((c) => this.callDetail(c)),
      ...messages.messages.filter((m) => cost(m.price) !== null).map((m) => this.messageDetail(m)),
    ];
    return items.sort((a, b) => b.at.localeCompare(a.at)).slice(0, DETAILS_LIMIT);
  }

  private callDetail(c: TwilioCall): MathHouseDetailDto {
    const l = this.callLine(c);
    return {
      at: new Date(c.start_time ?? c.date_created).toISOString(),
      label: l.label,
      quantity: l.quantity,
      unit: l.unit,
      unitPrice: l.unitPrice,
      amount: l.amount,
      currency: l.currency,
      math: l.math,
    };
  }

  private messageDetail(m: TwilioMessage): MathHouseDetailDto {
    const l = this.messageLine([m]);
    return { at: new Date(m.date_sent ?? m.date_created).toISOString(), ...l };
  }

  /** One call leg: which leg it is, its started minutes and its price. */
  private callLine(c: TwilioCall): CostLineDto {
    const seconds = Number(c.duration ?? 0);
    const minutes = Math.ceil(seconds / 60);
    const price = cost(c.price);
    const currency = (c.price_unit ?? 'USD').toUpperCase();
    const label = c.from.startsWith('client:')
      ? 'Browser (WebRTC) leg'
      : c.to.startsWith('client:')
        ? 'Browser (WebRTC) leg, answering'
        : c.direction === 'inbound'
          ? `Inbound leg from ${shortNumber(c.from)}`
          : `Outbound leg to ${shortNumber(c.to)}`;
    if (price === null) {
      return {
        ...line({ label, quantity: minutes, unit: 'min', amount: 0, currency }),
        math: `${minutes} min: price not posted yet`,
        note: PENDING,
      };
    }
    return line({
      label: `${label} (${seconds} s)`,
      quantity: minutes,
      unit: 'min',
      amount: price,
      currency,
      unitPrice: minutes ? exact(price / minutes) : null,
    });
  }

  /** A batch of texts: how many, their segments, and what they cost. */
  private messageLine(batch: TwilioMessage[]): CostLineDto {
    const segments = batch.reduce((n, m) => n + Number(m.num_segments || 1), 0);
    const amount = batch.reduce((sum, m) => sum + (cost(m.price) ?? 0), 0);
    const currency = (batch[0].price_unit ?? 'USD').toUpperCase();
    const inbound = batch[0].direction === 'inbound';
    const who = inbound ? `from ${shortNumber(batch[0].from)}` : `to ${shortNumber(batch[0].to)}`;
    const label =
      batch.length === 1
        ? `${inbound ? 'Inbound' : 'Outbound'} text ${who}`
        : `${batch.length} ${inbound ? 'inbound' : 'outbound'} texts`;
    return line({ label, quantity: segments, unit: 'segments', amount, currency });
  }

  // ── the last bundled charge ───────────────────────────────────────────────

  async lastCharge(): Promise<CostChargeBundleDto | null> {
    const [calls, messages] = await Promise.all([
      this.api<{ calls: TwilioCall[] }>('/Calls.json?PageSize=20'),
      this.api<{ messages: TwilioMessage[] }>('/Messages.json?PageSize=20'),
    ]);
    const root = newest(
      calls.calls.filter((c) => !c.parent_call_sid),
      (c) => c.start_time ?? c.date_created,
    );
    const lastText = newest(messages.messages, (m) => m.date_sent ?? m.date_created);
    const callAt = root ? new Date(root.start_time ?? root.date_created).getTime() : -Infinity;
    const textAt = lastText
      ? new Date(lastText.date_sent ?? lastText.date_created).getTime()
      : -Infinity;
    if (!root && !lastText) return null;
    return textAt > callAt
      ? this.textBundle(messages.messages, lastText!)
      : this.callBundle(root!, calls.calls);
  }

  private async callBundle(root: TwilioCall, recent: TwilioCall[]): Promise<CostChargeBundleDto> {
    let legs = [root, ...recent.filter((c) => c.parent_call_sid === root.sid)];
    if (legs.length === 1) {
      const children = await this.api<{ calls: TwilioCall[] }>(
        `/Calls.json?ParentCallSid=${root.sid}&PageSize=20`,
      );
      legs = [root, ...children.calls];
    }
    const lines = legs.map((c) => this.callLine(c));
    const recordings = await this.api<{
      recordings: { duration: string; price: string | null; price_unit: string | null }[];
    }>(`/Recordings.json?CallSid=${root.sid}&PageSize=20`).catch(() => ({ recordings: [] }));
    for (const r of recordings.recordings) {
      const price = cost(r.price);
      if (price === null || price === 0) continue;
      lines.push(
        line({
          label: `Recording (${r.duration} s)`,
          quantity: Math.ceil(Number(r.duration) / 60),
          unit: 'min',
          amount: price,
          currency: (r.price_unit ?? 'USD').toUpperCase(),
        }),
      );
    }
    const pstn = legs.find((c) => !c.to.startsWith('client:') && !c.from.startsWith('client:'));
    const outbound = root.from.startsWith('client:');
    const at = new Date(root.start_time ?? root.date_created);
    const pending = lines.some((l) => l.note === PENDING);
    const hours = Math.floor((Date.now() - at.getTime()) / 3_600_000);
    return {
      at: at.toISOString(),
      title: outbound
        ? `Call to ${shortNumber(pstn?.to ?? root.to)}`
        : `Call from ${shortNumber(root.from)}`,
      lines,
      total: exact(lines.reduce((s, l) => s + l.amount, 0)),
      currency: lines[0]?.currency ?? 'USD',
      pending,
      ...(pending && hours >= 1
        ? {
            note: `Twilio still hasn't priced ${hours >= 48 ? `this call ${Math.floor(hours / 24)} days` : `this call ${hours} h`} after it ended; the total changes when it does.`,
          }
        : {}),
    };
  }

  private textBundle(messages: TwilioMessage[], last: TwilioMessage): CostChargeBundleDto {
    const lastAt = new Date(last.date_sent ?? last.date_created).getTime();
    // A batch: the same direction, within a minute of the newest.
    const batch = messages.filter(
      (m) =>
        m.direction === last.direction &&
        lastAt - new Date(m.date_sent ?? m.date_created).getTime() <= 60_000,
    );
    const l = this.messageLine(batch);
    const pending = batch.some((m) => cost(m.price) === null);
    return {
      at: new Date(lastAt).toISOString(),
      title: l.label,
      lines: [l],
      total: l.amount,
      currency: l.currency,
      pending,
      ...(pending ? { note: "Twilio hasn't posted every text's price yet." } : {}),
    };
  }

  // ── rates for the ticking estimate ─────────────────────────────────────────

  async rate(to?: string, from?: string): Promise<CostRateDto | null> {
    const records =
      this.usage && Date.now() - this.usage.at < 3_600_000 ? this.usage.records : null;
    const usage =
      records ??
      (await this.usageRecords(new Date(Date.now() - 30 * 86_400_000), new Date()).catch(() => []));
    const client = usage.find((r) => r.category === 'calls-client');
    const clientRate =
      client && Number(client.usage) > 0
        ? exact(Number(client.price) / Number(client.usage))
        : CLIENT_LEG_PER_MINUTE;
    const extras = [{ label: 'Browser (WebRTC) leg', perMinute: clientRate, incrementSec: 60 }];

    if (to && /^\+\d{6,15}$/.test(to)) {
      const priced = await fetchJson<{
        outbound_call_prices?: { current_price: string; origination_prefixes: string[] }[];
        price_unit?: string;
      }>(
        'Twilio Pricing',
        `https://pricing.twilio.com/v2/Voice/Numbers/${encodeURIComponent(to)}`,
        {
          basic: this.auth,
        },
      ).catch(() => null);
      const prices = priced?.outbound_call_prices ?? [];
      const digits = (from ?? '').replace(/\D/g, '');
      let best: { price: number; prefix: string } | null = null;
      for (const p of prices) {
        for (const prefix of p.origination_prefixes) {
          const matches =
            prefix === 'ALL' || prefix === 'ROW' || (digits && digits.startsWith(prefix));
          const rank = prefix === 'ALL' || prefix === 'ROW' ? '' : prefix;
          if (matches && (!best || rank.length > best.prefix.length)) {
            best = { price: Number(p.current_price), prefix: rank };
          }
        }
      }
      if (best && Number.isFinite(best.price)) {
        return {
          perMinute: best.price,
          currency: (priced?.price_unit ?? 'USD').toUpperCase(),
          incrementSec: 60,
          source: `Twilio Pricing API for ${shortNumber(to)}${from ? ` from ${shortNumber(from)}` : ''}`,
          extras,
        };
      }
    }
    const outbound = usage.find((r) => r.category === 'calls-outbound');
    if (!outbound || !Number(outbound.usage)) return null;
    return {
      perMinute: exact(Number(outbound.price) / Number(outbound.usage)),
      currency: (outbound.price_unit || 'usd').toUpperCase(),
      incrementSec: 60,
      source: 'your 30-day average outbound rate on Twilio',
      extras,
    };
  }
}
