import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render as renderBase, screen, waitFor } from '@testing-library/react';
import type { ReactElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { useSwLineStore } from '../lib/sw-line';

import { SwSheetDialPage } from './sw-sheet-dial';

/** The SignalWire Dial page is the shared Dial workspace over the SignalWire call server. */

const sw = vi.hoisted(() => ({
  state: {} as Record<string, unknown>,
  callNumber: vi.fn(),
}));

// The cost panel has its own tests; it reads costs from the carrier-portal API.
vi.mock('../../components/live-cost-panel', () => ({ LiveCostPanel: () => null }));
vi.mock('../hooks/use-sw-phone', () => {
  const useSwPhone = (select: (s: Record<string, unknown>) => unknown) => select(sw.state);
  useSwPhone.getState = () => sw.state;
  return {
    useSwPhone,
    swPhone: {
      callNumber: sw.callNumber,
      hangup: vi.fn(),
      toggleMute: vi.fn(),
      sendDtmf: vi.fn(),
      reconnect: vi.fn(),
    },
    isSwCallLive: (state: string) => !['none', 'ended', 'failed'].includes(state),
  };
});
vi.mock('../lib/sw-api', () => ({
  swApi: { calls: vi.fn(async () => ({ items: [], nextCursor: null })) },
}));

function render(ui: ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderBase(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

vi.mock('react-router-dom', () => ({
  useParams: () => ({}),
  useSearchParams: () => [new URLSearchParams('number=%2B13125550177')],
  Link: ({ children }: { children: unknown }) => children,
}));

vi.mock('../../components/ai-agent-panel', () => ({ AiAgentPanel: () => null }));

function stubWebRtc() {
  Object.defineProperty(window, 'RTCPeerConnection', { value: function () {}, configurable: true });
  Object.defineProperty(navigator, 'mediaDevices', {
    value: { getUserMedia: vi.fn(async () => ({ getTracks: () => [] })) },
    configurable: true,
  });
}

async function dial(number: string) {
  await screen.findByText('Caller ID:', { exact: false });
  fireEvent.change(screen.getByLabelText('Destination (E.164)'), { target: { value: number } });
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Call' }));
  });
}

vi.mock('../../lib/api-client', () => {
  const finderStatus = {
    jobId: 'job1',
    status: 'RUNNING',
    total: 10,
    done: 4,
    found: 3,
    contactForms: 1,
    alreadyHadEmail: 0,
    workerOnline: true,
    workerLastSeen: null,
  };
  // The "FB groups" panel polls this on mount. A rejected status throws inside
  // the query and turns every dial test into a timeout.
  const fbGroupsIdle = {
    runId: null,
    status: null,
    stage: null,
    searches: 0,
    groupsFound: 0,
    joined: 0,
    likes: 0,
    comments: 0,
    replies: 0,
    follows: 0,
    dms: 0,
    reviewQueued: 0,
    note: null,
    startedAt: null,
    updatedAt: null,
    workerOnline: true,
    workerLastSeen: null,
    plan: null,
  };
  class MockApiError extends Error {
    constructor(
      readonly status: number,
      message: string,
      readonly payload?: unknown,
    ) {
      super(message);
      this.name = 'ApiError';
    }
  }

  // The WhatsApp dashboard reads its tab's run on mount. Null settings and an
  // empty run make it render its closed summary and nothing else.
  const whatsappIdle = {
    runId: null,
    status: null,
    tags: [],
    settings: {
      dailyLimit: 30,
      hourlyLimit: 6,
      gapSeconds: 90,
      windowStart: 9,
      windowEnd: 20,
      timeZone: 'America/Chicago',
      paused: false,
    },
    totals: {
      threads: 0,
      rows: 0,
      queued: 0,
      sent: 0,
      replied: 0,
      notOnWhatsApp: 0,
      invalidNumber: 0,
      held: 0,
      failed: 0,
      finished: 0,
    },
    today: {
      sent: 0,
      limit: 30,
      remaining: 30,
      lastHour: 0,
      hourlyLimit: 6,
      nextAt: null,
      waitReason: null,
    },
    steps: [],
    coverage: {
      rows: 0,
      rowsWithTag: 0,
      numbers: 0,
      primary: 0,
      more: 0,
      withoutNumber: 0,
      withoutTag: 0,
    },
    recent: [],
    workerOnline: true,
    workerLastSeen: null,
    startedAt: null,
    updatedAt: null,
  };
  return {
    ApiError: MockApiError,
    api: {
      calls: {
        lastDial: vi.fn().mockResolvedValue(null),
        lastDialed: vi.fn().mockResolvedValue(null),
        outboundAnalytics: vi.fn(() => new Promise(() => {})),
      },
      numbers: {
        get: vi.fn(() => new Promise(() => {})),
      },
      recordings: {
        startTwilioBackup: vi
          .fn()
          .mockResolvedValue({ recordingSid: 'RE9', alreadyRecording: false }),
      },
      voicemailDrop: {
        get: vi.fn().mockResolvedValue(null),
        drop: vi.fn(),
      },
      sheets: {
        status: vi
          .fn()
          .mockResolvedValue({ connected: true, email: null, configured: true, missing: [] }),
        listSpreadsheets: vi
          .fn()
          .mockResolvedValue([{ spreadsheetId: 'ss1', name: 'U.S. Conquest' }]),
        listTabs: vi.fn().mockResolvedValue([{ sheetId: 1, title: 'Texas' }]),
        dialList: vi.fn().mockResolvedValue({ sheetTitle: 'Texas', phoneColumn: 'G', rows: [] }),
        push: vi.fn(),
      },
      emailFinder: {
        start: vi.fn().mockResolvedValue(finderStatus),
        status: vi.fn().mockResolvedValue(finderStatus),
        setRunning: vi.fn(),
      },
      // The Phone Hunter switch reads its tab's state on mount: off here.
      phoneHunter: {
        start: vi.fn().mockResolvedValue({ ...finderStatus, jobId: null, status: null }),
        status: vi.fn().mockResolvedValue({ ...finderStatus, jobId: null, status: null }),
        setRunning: vi.fn(),
      },
      // The Deepen switch reads its tab's state on mount: off here.
      deepen: {
        start: vi.fn().mockResolvedValue({ ...finderStatus, jobId: null, status: null }),
        status: vi.fn().mockResolvedValue({ ...finderStatus, jobId: null, status: null }),
        setRunning: vi.fn(),
      },
      // The WhatsApp dashboard reads its tab's run on mount: none here.
      whatsapp: {
        settings: vi.fn().mockResolvedValue(null),
        saveSettings: vi.fn(),
        start: vi.fn(),
        status: vi.fn().mockResolvedValue(whatsappIdle),
        preview: vi.fn().mockResolvedValue(null),
        setRunStatus: vi.fn(),
        retryThread: vi.fn(),
      },
      // The Dial page's "FB groups" panel polls this on mount. Without it the
      // page throws inside the query and every dial test slows to a timeout.
      fbGroups: {
        start: vi.fn().mockResolvedValue(fbGroupsIdle),
        status: vi.fn().mockResolvedValue(fbGroupsIdle),
        setRunning: vi.fn().mockResolvedValue(fbGroupsIdle),
      },
    },
  };
});

function makeState(canCallPstn = true) {
  return {
    phase: 'ready',
    link: 'registered',
    error: null,
    bootstrap: {
      callerIds: [
        { id: 'cid1', e164: '+15093004000', label: 'Main', active: true, gatewayConfigured: true },
        { id: 'cid2', e164: '+15093004001', label: 'Spare', active: true, gatewayConfigured: true },
      ],
      settings: { defaultCallerIdId: 'cid1' },
      readiness: { canCallPstn },
    },
    call: { state: 'none', muted: false, notice: null },
  };
}

describe('SignalWire Dial page (shared Dial workspace)', () => {
  beforeEach(() => {
    window.localStorage.clear();
    useSwLineStore.setState({ lineId: null });
    stubWebRtc();
    sw.state = makeState();
    sw.callNumber.mockReset().mockImplementation(async () => {
      sw.state = { ...sw.state, call: { state: 'calling', muted: false, notice: null } };
    });
  });

  it('has the Twilio page layout, no recording, and keeps the call-back number', async () => {
    render(<SwSheetDialPage />);
    expect(screen.getByRole('heading', { name: 'Dial · SignalWire' })).toBeTruthy();
    // As on the Twilio page: the number is picked in the header, the page shows it.
    expect(await screen.findByText('+15093004000')).toBeTruthy();
    expect(screen.queryByRole('option', { name: /509\) 300-4001/ })).toBeNull();
    expect(screen.getByRole('heading', { name: 'Microphone' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Automatic' }).getAttribute('aria-pressed')).toBe(
      'true',
    );
    expect((screen.getByLabelText('Destination (E.164)') as HTMLInputElement).value).toBe(
      '+13125550177',
    );
    expect(
      (screen.getByRole('switch', { name: /Record call/ }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it('dials from the default caller ID until another is picked', async () => {
    render(<SwSheetDialPage />);
    await dial('+1 312 555 0123');
    await waitFor(() => expect(sw.callNumber).toHaveBeenCalledWith('+13125550123', 'cid1'));
  });

  it('dials from the number picked in the header', async () => {
    useSwLineStore.getState().setLineId('cid2');
    render(<SwSheetDialPage />);
    expect(await screen.findByText('+15093004001')).toBeTruthy();
    await dial('+1 312 555 0123');
    await waitFor(() => expect(sw.callNumber).toHaveBeenCalledWith('+13125550123', 'cid2'));
    expect(window.localStorage.getItem('pstn-signalwire.line')).toBe('cid2');
  });

  it('says so while no caller ID is assigned', async () => {
    sw.state = {
      ...makeState(),
      bootstrap: { ...(makeState().bootstrap as object), callerIds: [] },
    };
    render(<SwSheetDialPage />);
    expect(await screen.findByText(/No SignalWire caller ID is assigned to you yet/)).toBeTruthy();
  });

  it('says so, and does not dial, while the account cannot call the PSTN', async () => {
    sw.state = makeState(false);
    render(<SwSheetDialPage />);
    expect(await screen.findByText(/Outbound PSTN calling is not available/)).toBeTruthy();
    await dial('+1 312 555 0123');
    expect(sw.callNumber).not.toHaveBeenCalled();
  });
});
