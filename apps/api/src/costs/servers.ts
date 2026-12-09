import type { CostLineDto, CostSoftphone } from '@pstn-twilio/shared';

import { exact, line, money, qty } from './money';

/**
 * The servers each softphone's calls run through, with their list prices.
 *
 * Prices were read on 2026-12-09: Hetzner's from the Hetzner Cloud API (gross,
 * 20 % VAT, fsn1), Fly's from fly.io/docs/about/pricing (iad, the cheapest
 * region). They are recorded here rather than fetched live so the cost server
 * needs no Hetzner key: that token can delete servers and doesn't belong on a
 * web-facing API. Update this file when a plan changes.
 *
 * Billing: Hetzner charges per hour up to the monthly price; Fly charges per
 * second while a Machine runs. A server shared by several softphones is split
 * evenly between them (the rule the user chose on 2026-12-09).
 */

export interface ServerPart {
  label: string;
  /** Price per month, and per hour when the provider publishes one (Hetzner caps hours at the month). */
  monthly: number;
  hourly?: number;
}

export interface ServerEntry {
  name: string;
  provider: 'Hetzner' | 'Fly.io';
  what: string;
  currency: 'EUR' | 'USD';
  /** When it started running; no charge before this. */
  since: string;
  parts: ServerPart[];
  softphones: CostSoftphone[];
  note?: string;
}

export const PRICES_AS_OF = '2026-12-09';

/** Fly.io's list price for a running shared-cpu-1x Machine with 512 MB (iad). */
const FLY_SHARED_512 = 3.69;
/** Fly.io's dedicated IPv4 address. */
const FLY_IPV4 = 2;
/** Hetzner's primary IPv4 address, gross per month (fsn1). */
const HETZNER_IPV4 = 0.6;

export const SERVERS: ServerEntry[] = [
  {
    name: 'cpx02-hetzner',
    provider: 'Hetzner',
    what: 'FreeSWITCH + TURN media server (2.31.210.157)',
    currency: 'EUR',
    since: '2026-11-03T00:00:00Z',
    parts: [
      { label: 'cpx32 server (4 vCPU, 8 GB)', monthly: 42.588, hourly: 0.06828 },
      { label: 'IPv4 address', monthly: HETZNER_IPV4 },
    ],
    softphones: ['bulkvs', 'voipms', 'telnyx'],
    note: 'The same box also runs the Maps scraper containers; their share is not separated.',
  },
  {
    name: 'pstn-signalwire-media',
    provider: 'Hetzner',
    what: 'SignalWire FreeSWITCH + TURN media server (2.31.101.163)',
    currency: 'EUR',
    since: '2026-12-08T18:00:00Z',
    parts: [
      { label: 'cx23 server (2 vCPU, 4 GB)', monthly: 6.588, hourly: 0.01056 },
      { label: 'IPv4 address', monthly: HETZNER_IPV4 },
    ],
    softphones: ['signalwire'],
  },
  {
    name: 'pstn-twilio-api',
    provider: 'Fly.io',
    what: 'Main API (api.bestsoftphone.site): Twilio tokens and webhooks, the FreeSWITCH directory and dialplan',
    currency: 'USD',
    since: '2026-09-01T00:00:00Z',
    parts: [{ label: 'shared-cpu-1x Machine, 512 MB', monthly: FLY_SHARED_512 }],
    softphones: ['twilio', 'bulkvs', 'voipms', 'telnyx'],
    note: "This app's Fly organisation isn't visible from here, so a dedicated IPv4 (if any) isn't counted.",
  },
  {
    name: 'pstn-providers-api',
    provider: 'Fly.io',
    what: 'Carrier-portal API (pstn-api.bestsoftphone.site)',
    currency: 'USD',
    since: '2026-12-09T13:01:24Z',
    parts: [
      { label: 'shared-cpu-1x Machine, 512 MB', monthly: FLY_SHARED_512 },
      { label: 'Dedicated IPv4 address', monthly: FLY_IPV4 },
    ],
    softphones: ['voipms', 'telnyx'],
  },
  {
    name: 'pstn-signalwire-api',
    provider: 'Fly.io',
    what: 'SignalWire API (signalwire-api.bestsoftphone.site)',
    currency: 'USD',
    since: '2026-12-08T18:35:03Z',
    parts: [
      { label: 'shared-cpu-1x Machine, 512 MB', monthly: FLY_SHARED_512 },
      { label: 'Dedicated IPv4 address', monthly: FLY_IPV4 },
    ],
    softphones: ['signalwire'],
  },
];

/** Hours in an average month, the divisor for a monthly price without an hourly one. */
const HOURS_PER_MONTH = 730;

/**
 * The servers' lines for one softphone over a window: each part's hours in the
 * window × its hourly price (capped at the monthly price), then this softphone's
 * even share.
 */
export function serverLines(softphone: CostSoftphone, from: Date, to: Date): CostLineDto[] {
  const lines: CostLineDto[] = [];
  for (const server of SERVERS) {
    if (!server.softphones.includes(softphone)) continue;
    const start = Math.max(from.getTime(), new Date(server.since).getTime());
    const hours = Math.max(0, (to.getTime() - start) / 3_600_000);
    if (hours === 0) continue;
    const share = server.softphones.length;
    for (const part of server.parts) {
      const hourly = part.hourly ?? part.monthly / HOURS_PER_MONTH;
      const full = Math.min(hours * hourly, part.monthly * Math.max(1, hours / HOURS_PER_MONTH));
      const capped = full < hours * hourly;
      const amount = exact(full / share);
      const hoursText = qty(Math.round(hours * 10) / 10);
      const perHour = part.hourly
        ? `${money(part.hourly, server.currency)}/hour`
        : `(${money(part.monthly, server.currency)}/month ÷ ${HOURS_PER_MONTH} h)`;
      const others = server.softphones.filter((s) => s !== softphone);
      lines.push({
        ...line({
          label: `${server.provider} ${server.name}: ${part.label}`,
          quantity: exact(hours),
          unit: 'hours',
          amount,
          currency: server.currency,
        }),
        math:
          `${hoursText} h × ${perHour}` +
          (capped
            ? ` = capped at the ${money(part.monthly, server.currency)} monthly price`
            : ` = ${money(full, server.currency)}`) +
          (share > 1 ? ` ÷ ${share} softphones = ${money(amount, server.currency)}` : ''),
        note: [
          server.what,
          share > 1 ? `Shared with ${others.join(', ')}.` : null,
          server.note ?? null,
          `${server.provider} list price as of ${PRICES_AS_OF}.`,
        ]
          .filter(Boolean)
          .join(' '),
      });
    }
  }
  return lines;
}
