import type { CostLiveDto, MathHouseDto, UserDto } from '@pstn-twilio/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useAuthStore } from '../lib/auth-store';
import { costsApi, formatClockMs, formatMoney } from '../lib/costs-api';

import { estimateCall, LiveCostPanel } from './live-cost-panel';
import { MathHousePage } from './math-house';

vi.mock('../lib/costs-api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/costs-api')>()),
  costsApi: { live: vi.fn(), mathHouse: vi.fn() },
}));

const live = vi.mocked(costsApi.live);
const mathHouse = vi.mocked(costsApi.mathHouse);

const TWILIO: CostLiveDto = {
  softphone: 'twilio',
  carrierName: 'Twilio',
  balance: {
    amount: 19.75955,
    currency: 'USD',
    fetchedAt: '2026-12-09T16:52:41.208Z',
    source: 'Twilio Balance API',
    error: null,
  },
  lastCharge: {
    at: '2026-12-09T16:40:00.000Z',
    title: 'Call to +1 408 555 0100',
    lines: [
      {
        label: 'Browser (WebRTC) leg (125 s)',
        quantity: 3,
        unit: 'min',
        unitPrice: 0.004,
        amount: 0.012,
        currency: 'USD',
        math: '3 min × $0.004/min = $0.012',
      },
      {
        label: 'Outbound leg to +1 408 555 0100 (120 s)',
        quantity: 2,
        unit: 'min',
        unitPrice: 0.014,
        amount: 0.028,
        currency: 'USD',
        math: '2 min × $0.014/min = $0.028',
      },
    ],
    total: 0.04,
    currency: 'USD',
    pending: false,
  },
  lastChargeError: null,
  rate: {
    perMinute: 0.014,
    currency: 'USD',
    incrementSec: 60,
    source: 'Twilio Pricing API for +1 408 555 0100',
    extras: [{ label: 'Browser (WebRTC) leg', perMinute: 0.004, incrementSec: 60 }],
  },
};

function wrap(ui: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>{ui}</MemoryRouter>
    </QueryClientProvider>,
  );
}

function signIn(role: UserDto['role']) {
  useAuthStore.setState({ user: { id: 'u', email: 'o@example.com', role } as UserDto, token: 't' });
}

beforeEach(() => {
  live.mockReset();
  mathHouse.mockReset();
  signIn('OWNER');
});

afterEach(() => {
  useAuthStore.setState({ user: null, token: null });
});

describe('money and time', () => {
  it('shows every digit the carrier billed and the time to the millisecond', () => {
    expect(formatMoney(19.75955, 'USD')).toBe('$19.75955');
    expect(formatMoney(1234.5, 'USD')).toBe('$1,234.50');
    expect(formatMoney(14.196, 'EUR')).toBe('€14.196');
    expect(formatClockMs(new Date(2026, 11, 9, 17, 52, 41, 8))).toBe('17:52:41.008');
  });

  it('estimates a call with the carrier’s rounding, leg by leg', () => {
    const e = estimateCall(TWILIO.rate!, 61);
    // 61 s is 2 started minutes on each leg: 2 × $0.014 + 2 × $0.004.
    expect(e.billedNow).toBeCloseTo(0.036, 9);
    expect(e.running).toBeCloseTo((61 / 60) * 0.018, 9);
    expect(e.math).toEqual([
      'call: 2 min × $0.014/min = $0.028',
      'Browser (WebRTC) leg: 2 min × $0.004/min = $0.008',
    ]);
  });

  it('bills a leg that runs from dialling for the ringing too', () => {
    // 50 s since dialling, 30 s since the answer: one started minute on each leg.
    const e = estimateCall(TWILIO.rate!, 30, 50);
    expect(e.billedNow).toBeCloseTo(0.018, 9);
    expect(e.running).toBeCloseTo((30 / 60) * 0.014 + (50 / 60) * 0.004, 9);
    // Ringing, not answered: the browser leg only.
    expect(estimateCall(TWILIO.rate!, 0, 20).billedNow).toBeCloseTo(0.004, 9);
  });
});

describe('LiveCostPanel', () => {
  it('shows the balance, when it was read, and the last charge with its math', async () => {
    live.mockResolvedValue(TWILIO);
    wrap(
      <LiveCostPanel
        softphone="twilio"
        callActive={false}
        callOpen={false}
        destination="+14085550100"
        from="+18776524532"
      />,
    );
    expect(await screen.findByTestId('cost-balance')).toHaveTextContent('$19.75955');
    expect(
      screen.getByText(
        new RegExp(`read from Twilio Balance API at ${formatClockMs(TWILIO.balance.fetchedAt)}`),
      ),
    ).toBeInTheDocument();
    expect(screen.getByText('3 min × $0.004/min = $0.012')).toBeInTheDocument();
    expect(screen.getByText('2 min × $0.014/min = $0.028')).toBeInTheDocument();
    expect(screen.getByText('$0.04')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Math House/ })).toHaveAttribute('href', '/math-house');
    expect(live).toHaveBeenCalledWith('twilio', '+14085550100', '+18776524532');
  });

  it('ticks an estimate from ringing to hang-up and keeps it until the carrier posts the charge', async () => {
    live.mockResolvedValue(TWILIO);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const panel = (callActive: boolean, callOpen: boolean) => (
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <LiveCostPanel
            softphone="twilio"
            callActive={callActive}
            callOpen={callOpen}
            destination="+14085550100"
            from="+18776524532"
          />
        </MemoryRouter>
      </QueryClientProvider>
    );
    const view = render(panel(true, false));
    await screen.findByTestId('cost-balance');
    // Ringing: only the browser leg is billed, from its first started minute.
    expect(await screen.findByText(/ringing 0:0/)).toBeInTheDocument();
    expect(await screen.findByText('$0.004')).toBeInTheDocument();

    view.rerender(panel(true, true));
    // Answered: the phone leg's first started minute is added.
    expect(await screen.findByText('$0.018')).toBeInTheDocument();
    expect(screen.getByText('≈ $19.74155', { exact: false })).toBeInTheDocument();

    view.rerender(panel(false, false));
    expect(await screen.findByText(/until Twilio posts the charge/)).toBeInTheDocument();
  });

  it('says which setting is missing instead of a $0 balance', async () => {
    live.mockResolvedValue({
      ...TWILIO,
      softphone: 'telnyx',
      carrierName: 'Telnyx',
      balance: {
        ...TWILIO.balance,
        amount: null,
        error: 'TELNYX_API_KEY is not set on this server.',
      },
      lastCharge: null,
      lastChargeError: 'TELNYX_API_KEY is not set on this server.',
      rate: null,
    });
    wrap(
      <LiveCostPanel
        softphone="telnyx"
        callActive={false}
        callOpen={false}
        destination={null}
        from={null}
      />,
    );
    expect(await screen.findAllByText(/TELNYX_API_KEY is not set/)).toHaveLength(2);
    expect(screen.getByTestId('cost-balance')).toHaveTextContent('—');
  });

  it('shows the Magenta eSIM as a flat rate', async () => {
    live.mockResolvedValue({
      softphone: 'magenta',
      carrierName: 'Magenta',
      balance: {
        amount: null,
        currency: 'EUR',
        fetchedAt: TWILIO.balance.fetchedAt,
        source: 'x',
        error: 'none',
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
      flatRate: 'Magenta eSIM: calls go out on your flat-rate mobile plan.',
    });
    wrap(
      <LiveCostPanel
        softphone="magenta"
        callActive={false}
        callOpen={false}
        destination={null}
        from={null}
      />,
    );
    expect(await screen.findByText(/flat-rate mobile plan/)).toBeInTheDocument();
    expect(screen.queryByTestId('cost-balance')).not.toBeInTheDocument();
  });

  it('is not shown to people who don’t pay the bills', () => {
    signIn('OPERATOR');
    const { container } = wrap(
      <LiveCostPanel
        softphone="twilio"
        callActive={false}
        callOpen={false}
        destination={null}
        from={null}
      />,
    );
    expect(container).toBeEmptyDOMElement();
    expect(live).not.toHaveBeenCalled();
  });
});

describe('MathHousePage', () => {
  const house: MathHouseDto = {
    softphone: 'telnyx',
    from: '2026-11-09T12:00:00.000Z',
    to: '2026-12-09T12:00:00.000Z',
    generatedAt: '2026-12-09T12:00:01.000Z',
    sections: [
      {
        title: 'Telnyx',
        source: 'Telnyx detail records',
        lines: [
          {
            label: 'Outbound call minutes (billed) (1 call)',
            quantity: 1,
            unit: 'min',
            unitPrice: 0.05,
            amount: 0.05,
            currency: 'USD',
            math: '1 min × $0.05/min = $0.05',
          },
        ],
        totals: [{ amount: 0.05, currency: 'USD' }],
        error: null,
      },
      {
        title: 'Servers',
        source: 'Hetzner and Fly.io list prices',
        lines: [
          {
            label: 'Hetzner cpx02-hetzner: cpx32 server (4 vCPU, 8 GB)',
            quantity: 720,
            unit: 'hours',
            unitPrice: null,
            amount: 14.196,
            currency: 'EUR',
            math: '720 h × €0.06828/hour = capped at the €42.588 monthly price ÷ 3 softphones = €14.196',
            note: 'Shared with bulkvs, voipms.',
          },
        ],
        totals: [{ amount: 14.196, currency: 'EUR' }],
        error: null,
      },
    ],
    totals: [
      { amount: 0.05, currency: 'USD' },
      { amount: 14.196, currency: 'EUR' },
    ],
    days: [
      { day: '2026-12-09', totals: [{ amount: 0.05, currency: 'USD' }] },
      { day: '2026-12-08', totals: [] },
    ],
    details: [
      {
        at: '2026-12-08T23:12:06.000Z',
        label: 'Call to +43 664 1234041 (26 s talked, 60 s billed)',
        quantity: 1,
        unit: 'min',
        unitPrice: 0.05,
        amount: 0.05,
        currency: 'USD',
        math: '1 min × $0.05/min = $0.05',
      },
    ],
    detailsOmitted: 12,
    notes: ['Telnyx bills calls in steps.'],
  };

  it('adds each section up, per currency, with every line’s math and the itemised charges', async () => {
    mathHouse.mockResolvedValue(house);
    wrap(<MathHousePage softphone="telnyx" />);
    expect(await screen.findByText('$0.05 + €14.196')).toBeInTheDocument();
    expect(screen.getByText('Telnyx $0.05 + Servers €14.196')).toBeInTheDocument();
    expect(
      screen.getByText(/capped at the €42.588 monthly price ÷ 3 softphones/),
    ).toBeInTheDocument();
    expect(
      screen.getByText('Call to +43 664 1234041 (26 s talked, 60 s billed)'),
    ).toBeInTheDocument();
    expect(screen.getByText(/12 older ones are counted in the totals/)).toBeInTheDocument();
    expect(screen.getByText('Telnyx bills calls in steps.')).toBeInTheDocument();
  });

  it('keeps a carrier’s refusal inside its own section', async () => {
    mathHouse.mockResolvedValue({
      ...house,
      sections: [
        {
          ...house.sections[0]!,
          lines: [],
          totals: [],
          error: 'VoIP.ms refused the API username or password.',
        },
        house.sections[1]!,
      ],
    });
    wrap(<MathHousePage softphone="voipms" />);
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'VoIP.ms refused the API username or password.',
    );
    await waitFor(() => expect(screen.getByText(/Servers €14.196/)).toBeInTheDocument());
  });
});
