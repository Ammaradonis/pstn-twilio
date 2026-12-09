/**
 * The cost panel and the Math House: every figure is the carrier's own, the math
 * shown adds up, and a carrier that refuses says why instead of showing $0.
 */
import type { ConfigService } from '@nestjs/config';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { backgroundJobsEnabled } from '../common/background-jobs';

import { BulkvsCosts } from './carriers/bulkvs-costs';
import { sameCountry } from './carriers/carrier';
import { SignalwireCosts } from './carriers/signalwire-costs';
import { TelnyxCosts } from './carriers/telnyx-costs';
import { TwilioCosts } from './carriers/twilio-costs';
import { VoipmsCosts } from './carriers/voipms-costs';
import { CostsService } from './costs.service';
import { cost, exact, inferIncrement, line, money, totals } from './money';
import { serverLines } from './servers';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const env =
  (values: Record<string, string>) =>
  (name: string): string | undefined =>
    values[name];

/** Answers fetch by the first route whose pattern the URL contains. */
function stubFetch(routes: [string | RegExp, unknown, number?][]) {
  const calls: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      calls.push(url);
      const hit = routes.find(([p]) => (typeof p === 'string' ? url.includes(p) : p.test(url)));
      if (!hit) return new Response('{"message":"no route"}', { status: 404 });
      return new Response(JSON.stringify(hit[1]), { status: hit[2] ?? 200 });
    }),
  );
  return calls;
}

describe('money', () => {
  it('keeps every significant digit of a sub-cent price', () => {
    expect(money(0.0083, 'USD')).toBe('$0.0083');
    expect(money(42.588, 'EUR')).toBe('€42.588');
    expect(money(1.2, 'USD')).toBe('$1.20');
    expect(money(0, 'USD')).toBe('$0.00');
    expect(money(0.1 + 0.2, 'USD')).toBe('$0.30');
  });

  it('writes a line as quantity × unit price = amount', () => {
    expect(
      line({
        label: 'x',
        quantity: 37,
        unit: 'min',
        amount: 0.518,
        currency: 'USD',
        unitPrice: 0.014,
      }).math,
    ).toBe('37 min × $0.014/min = $0.518');
    // No unit price from the carrier: an average, and it says so.
    expect(
      line({ label: 'x', quantity: 4, unit: 'segments', amount: 0.0332, currency: 'USD' }).math,
    ).toBe('4 segments × $0.0083/segment (average) = $0.0332');
  });

  it('says “1 number”, not “1 numbers”', () => {
    expect(
      line({ label: 'x', quantity: 1, unit: 'numbers', amount: 2.15, currency: 'USD' }).math,
    ).toBe('1 number × $2.15/number (average) = $2.15');
  });

  it('reads carrier price strings as positive costs and missing ones as null', () => {
    expect(cost('-0.00830')).toBe(0.0083);
    expect(cost(null)).toBeNull();
    expect(cost('')).toBeNull();
    expect(cost('abc')).toBeNull();
  });

  it('adds totals per currency, never across them', () => {
    expect(
      totals([
        { amount: 1.1, currency: 'USD' },
        { amount: 2, currency: 'EUR' },
        { amount: 0.2, currency: 'USD' },
      ]),
    ).toEqual([
      { currency: 'USD', amount: 1.3 },
      { currency: 'EUR', amount: 2 },
    ]);
  });

  it('infers the billing step from billed against talked seconds', () => {
    expect(inferIncrement(61, 120)).toBe(60);
    expect(inferIncrement(61, 66)).toBe(6);
    expect(inferIncrement(61, 61)).toBe(1);
  });
});

describe('servers', () => {
  const to = new Date('2026-12-09T12:00:00Z');
  const from = new Date(to.getTime() - 30 * 86_400_000);

  it('splits a shared server evenly and shows the division', () => {
    const lines = serverLines('telnyx', from, to);
    const box = lines.find((l) => l.label.includes('cpx02-hetzner') && l.label.includes('cpx32'))!;
    // 720 h × €0.06828 = €49.16, capped at the €42.588 monthly price, ÷ 3 softphones.
    expect(box.currency).toBe('EUR');
    expect(box.amount).toBeCloseTo(42.588 / 3, 6);
    expect(box.math).toContain('capped at the €42.588 monthly price');
    expect(box.math).toContain('÷ 3 softphones');
    expect(box.note).toContain('Shared with bulkvs, voipms');
  });

  it('charges nothing before a server existed', () => {
    const lines = serverLines('signalwire', from, to);
    const media = lines.find(
      (l) => l.label.includes('pstn-signalwire-media') && l.label.includes('cx23'),
    )!;
    // Up since 2026-12-08T18:00Z: 18 hours by noon on the 9th.
    expect(media.quantity).toBeCloseTo(18, 6);
    expect(media.amount).toBeCloseTo(18 * 0.01056, 6);
  });

  it('lists no servers for the Magenta eSIM', () => {
    expect(serverLines('magenta', from, to)).toEqual([]);
  });
});

describe('Twilio', () => {
  const twilio = new TwilioCosts(
    env({ TWILIO_ACCOUNT_SID: `AC${'0'.repeat(32)}`, TWILIO_AUTH_TOKEN: 't' }),
  );
  const usage = (category: string, usageValue: string, price: string, count = '1') => ({
    category,
    count,
    usage: usageValue,
    usage_unit: 'minutes',
    price,
    price_unit: 'usd',
  });

  it('itemises the 30 days and the lines add up to Twilio’s own total', async () => {
    stubFetch([
      [
        '/Usage/Records.json',
        {
          usage_records: [
            usage('totalprice', '0', '3.50'),
            usage('calls', '0', '2.40'),
            usage('calls-outbound', '100', '1.40'),
            usage('calls-client', '250', '1.00'),
            usage('sms-outbound', '40', '0.33'),
            usage('phonenumbers-tollfree', '1', '0.50'),
            usage('a2p-registration-fees', '1', '0.27'),
          ],
          next_page_uri: null,
        },
      ],
      [
        '/Usage/Records/Daily.json',
        { usage_records: [{ ...usage('totalprice', '0', '1.25'), start_date: '2026-12-08' }] },
      ],
      ['/Calls.json', { calls: [] }],
      ['/Messages.json', { messages: [] }],
    ]);
    const w = await twilio.window(
      new Date('2026-11-09T12:00:00Z'),
      new Date('2026-12-09T12:00:00Z'),
    );
    const sum = exact(w.lines.reduce((s, l) => s + l.amount, 0));
    expect(sum).toBe(3.5);
    expect(w.lines.map((l) => l.label)).toEqual([
      'Outbound call minutes',
      'Browser (WebRTC) leg minutes',
      'Outbound text segments',
      'Toll-free number rental',
      'Other Twilio charges',
    ]);
    expect(w.lines[0].math).toBe('100 min × $0.014/min (average) = $1.40');
    expect(w.lines.at(-1)!.note).toContain('a2p-registration-fees $0.27');
    expect(w.days.find((d) => d.day === '2026-12-08')!.amount).toBe(1.25);
  });

  it('bundles the last call with its browser leg and outbound leg', async () => {
    stubFetch([
      [
        /Calls\.json\?PageSize/,
        {
          calls: [
            {
              sid: 'CAparent',
              parent_call_sid: null,
              from: 'client:owner',
              to: '+18776524532',
              direction: 'inbound',
              status: 'completed',
              start_time: 'Tue, 09 Dec 2026 10:00:00 +0000',
              date_created: 'Tue, 09 Dec 2026 10:00:00 +0000',
              duration: '125',
              price: '-0.01200',
              price_unit: 'USD',
            },
            {
              sid: 'CAchild',
              parent_call_sid: 'CAparent',
              from: '+18776524532',
              to: '+14085550100',
              direction: 'outbound-dial',
              status: 'completed',
              start_time: 'Tue, 09 Dec 2026 10:00:05 +0000',
              date_created: 'Tue, 09 Dec 2026 10:00:05 +0000',
              duration: '120',
              price: null,
              price_unit: 'USD',
            },
          ],
        },
      ],
      ['/Messages.json', { messages: [] }],
      ['/Recordings.json', { recordings: [] }],
    ]);
    const bundle = (await twilio.lastCharge())!;
    expect(bundle.title).toBe('Call to +1 408 555 0100');
    expect(bundle.lines[0].label).toBe('Browser (WebRTC) leg (125 s)');
    expect(bundle.lines[0].math).toBe('3 min × $0.004/min = $0.012');
    expect(bundle.lines[1].math).toBe('2 min: price not posted yet');
    expect(bundle.pending).toBe(true);
    expect(bundle.total).toBe(0.012);
  });

  it('takes the exact rate for the number from the Pricing API, by the caller ID’s prefix', async () => {
    stubFetch([
      [
        '/Usage/Records.json',
        { usage_records: [usage('calls-client', '100', '0.40')], next_page_uri: null },
      ],
      [
        'pricing.twilio.com',
        {
          price_unit: 'USD',
          outbound_call_prices: [
            { current_price: '0.0140', origination_prefixes: ['ALL'] },
            { current_price: '0.0220', origination_prefixes: ['1877', '1888'] },
          ],
        },
      ],
    ]);
    const rate = (await twilio.rate('+14085550100', '+18776524532'))!;
    expect(rate.perMinute).toBe(0.022);
    expect(rate.incrementSec).toBe(60);
    expect(rate.extras).toEqual([
      { label: 'Browser (WebRTC) leg', perMinute: 0.004, incrementSec: 60 },
    ]);
  });

  it('keeps the account id out of an error', async () => {
    stubFetch([['/Balance.json', { message: `Account AC${'a'.repeat(32)} is not active` }, 401]]);
    await expect(twilio.balance()).rejects.toThrow(
      'Twilio refused: HTTP 401, Account AC… is not active',
    );
  });
});

describe('BulkVS', () => {
  const bulkvs = new BulkvsCosts(env({ BULKVS_API_USERNAME: 'u', BULKVS_PRIMARY_TOKEN: 'k' }));

  it('treats “no records” as no charges, not as an error', async () => {
    stubFetch([
      [/\/(voice|mdr)\?/, { Status: 'Failed', Code: '6404', Description: 'No Records Found' }, 404],
    ]);
    expect(await bulkvs.lastCharge()).toBeNull();
  });

  it('shows a call with BulkVS’s own per-minute rate', async () => {
    stubFetch([
      [
        '/voice?',
        [
          {
            callStart: '2026-12-09 10:00:00',
            durationSecs: '90',
            callSource: '18776524532',
            callDestination: '14085550100',
            callID: 'x',
            perMinute: '0.0019',
            amount: '0.00285',
            callType: 'Outbound',
          },
        ],
      ],
      ['/mdr?', { Description: 'No Records Found' }, 404],
    ]);
    const bundle = (await bulkvs.lastCharge())!;
    expect(bundle.title).toBe('Call to +1 408 555 0100 (90 s)');
    expect(bundle.lines[0].math).toBe('1.5 min × $0.0019/min = $0.00285');
    expect(bundle.at).toBe('2026-12-09T10:00:00.000Z');
  });

  it('asks for at most 31 days', async () => {
    const calls = stubFetch([[/\/(voice|mdr)\?/, []]]);
    const to = new Date('2026-12-09T12:00:00Z');
    await bulkvs.window(new Date(to.getTime() - 40 * 86_400_000), to);
    const start = Number(/Start=(\d+)/.exec(calls[0])![1]);
    expect(to.getTime() / 1000 - start).toBeLessThanOrEqual(31 * 86_400);
  });
});

describe('VoIP.ms', () => {
  const voipms = new VoipmsCosts(env({ VOIP_MS_API_USERNAME: 'a@b.c', VOIP_MS_API_PASSWORD: 'p' }));

  it('says how to fix a refused server address', async () => {
    stubFetch([['voip.ms', { status: 'ip_not_enabled' }]]);
    await expect(voipms.balance()).rejects.toThrow(
      /add it under Main Menu → SOAP and REST\/JSON API/,
    );
  });

  it('reads “no calls” as an empty month', async () => {
    stubFetch([['voip.ms', { status: 'no_cdr' }]]);
    const w = await voipms.window(
      new Date('2026-11-09T00:00:00Z'),
      new Date('2026-12-09T00:00:00Z'),
    );
    expect(w.lines).toEqual([]);
    expect(w.days).toHaveLength(31);
  });
});

describe('SignalWire', () => {
  const sw = new SignalwireCosts(
    env({ SIGNALWIRE_SPACE: 'space', SIGNALWIRE_PROJECT_ID: 'p', SIGNALWIRE_API_TOKEN: 't' }),
  );

  it('explains that the balance needs a Personal Access Token', async () => {
    await expect(sw.balance()).rejects.toThrow(/Personal Access Token/);
  });

  it('itemises a call by SignalWire’s own charge details', async () => {
    stubFetch([
      [
        '/api/voice/logs',
        {
          data: [
            {
              id: '1',
              from: '+18776524532',
              to: '+14085550100',
              direction: 'outbound',
              status: 'completed',
              billing_ms: 30_000,
              charge: 0.0051,
              charge_details: [
                { description: 'Outbound PSTN', charge: 0.0041 },
                { description: 'SIP', charge: 0.001 },
              ],
              created_at: '2026-12-09T10:00:00Z',
            },
          ],
        },
      ],
      ['/api/messaging/logs', { data: [] }],
    ]);
    const bundle = (await sw.lastCharge())!;
    expect(bundle.title).toBe('Call to +1 408 555 0100 (30 s billed)');
    expect(bundle.lines.map((l) => l.label)).toEqual(['Outbound PSTN', 'SIP']);
    expect(bundle.total).toBe(0.0051);
  });
});

describe('Telnyx', () => {
  it('shows billed seconds next to talk time', async () => {
    stubFetch([
      [
        'record_type]=sip-trunking',
        {
          data: [
            {
              started_at: '2026-12-09T10:00:00Z',
              direction: 'outbound',
              cli: '+18776524532',
              cld: '+14085550100',
              call_sec: 7,
              billed_sec: 60,
              rate: '0.005',
              cost: '0.005',
              currency: 'USD',
            },
          ],
          meta: { total_pages: 1 },
        },
      ],
      ['record_type]=messaging', { data: [], meta: { total_pages: 1 } }],
    ]);
    const telnyx = new TelnyxCosts(env({ TELNYX_API_KEY: 'k' }));
    const bundle = (await telnyx.lastCharge())!;
    expect(bundle.title).toBe('Call to +1 408 555 0100 (7 s talked, 60 s billed)');
    expect(bundle.lines[0].math).toBe('1 min × $0.005/min = $0.005');
    const rate = (await telnyx.rate('+14085550199'))!;
    expect(rate.incrementSec).toBe(60);
  });

  it('never reuses another country’s rate', async () => {
    stubFetch([
      [
        'record_type]=sip-trunking',
        {
          data: [
            {
              started_at: '2026-12-09T10:00:00Z',
              direction: 'outbound',
              cld: '+436641234041',
              call_sec: 26,
              billed_sec: 60,
              rate: '0.05',
              cost: '0.05',
              currency: 'USD',
            },
          ],
          meta: { total_pages: 1 },
        },
      ],
    ]);
    const telnyx = new TelnyxCosts(env({ TELNYX_API_KEY: 'k' }));
    expect(await telnyx.rate('+14085550100')).toBeNull();
    expect((await telnyx.rate('+436601112222'))!.perMinute).toBe(0.05);
  });

  it('matches countries loosely but never across +1', () => {
    expect(sameCountry('+14085550100', '18776524532')).toBe(true);
    expect(sameCountry('+14085550100', '+436641234041')).toBe(false);
    expect(sameCountry('+436641234041', '+43 660 111 2222')).toBe(true);
    expect(sameCountry('', '+1408')).toBe(false);
  });
});

describe('CostsService', () => {
  const config = (values: Record<string, string>) =>
    ({ get: (name: string) => values[name] }) as unknown as ConfigService;

  it('refuses a softphone it doesn’t know', () => {
    expect(() => CostsService.parse('skype')).toThrow('No softphone called "skype".');
    expect(CostsService.parse('voipms')).toBe('voipms');
  });

  it('says which setting is missing instead of showing $0', async () => {
    const live = await new CostsService(config({})).live('telnyx');
    expect(live.balance.amount).toBeNull();
    expect(live.balance.error).toBe('TELNYX_API_KEY is not set on this server.');
  });

  it('shows the Magenta eSIM as a flat rate at €0 a minute', async () => {
    const live = await new CostsService(config({})).live('magenta');
    expect(live.rate!.perMinute).toBe(0);
    expect(live.flatRate).toContain('flat-rate');
  });

  it('reuses a balance for a few seconds and stamps when it was read', async () => {
    const calls = stubFetch([
      ['/balance', { data: { balance: '12.345', currency: 'USD' } }],
      ['/detail_records', { data: [], meta: { total_pages: 1 } }],
    ]);
    const service = new CostsService(config({ TELNYX_API_KEY: 'k' }));
    const first = await service.live('telnyx');
    const second = await service.live('telnyx');
    expect(first.balance.amount).toBe(12.345);
    expect(first.balance.fetchedAt).toMatch(/\.\d{3}Z$/);
    expect(second.balance.fetchedAt).toBe(first.balance.fetchedAt);
    expect(calls.filter((u) => u.endsWith('/balance'))).toHaveLength(1);
  });

  it('keeps a carrier’s failure in its own section of the Math House', async () => {
    stubFetch([['voip.ms', { status: 'invalid_credentials' }]]);
    const house = await new CostsService(
      config({ VOIP_MS_API_USERNAME: 'a', VOIP_MS_API_PASSWORD: 'b' }),
    ).mathHouse('voipms');
    expect(house.sections[0]).toMatchObject({
      title: 'VoIP.ms',
      error: 'VoIP.ms refused the API username or password.',
    });
    expect(house.sections[1].title).toBe('Servers');
    expect(house.totals.map((t) => t.currency).sort()).toEqual(['EUR', 'USD']);
  });
});

describe('background jobs switch', () => {
  it('is on unless a deployment turns it off', () => {
    expect(backgroundJobsEnabled({})).toBe(true);
    expect(backgroundJobsEnabled({ BACKGROUND_JOBS_ENABLED: 'true' })).toBe(true);
    for (const off of ['false', 'FALSE', '0', 'off', 'no', ' false ']) {
      expect(backgroundJobsEnabled({ BACKGROUND_JOBS_ENABLED: off })).toBe(false);
    }
  });
});
