import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render as renderBase, screen, waitFor } from '@testing-library/react';
import type { ReactElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { BulkvsDialPage } from './bulkvs-dial';

/** The BulkVS Dial page is the shared Dial workspace over the FreeSWITCH + BulkVS softphone. */

const sp = vi.hoisted(() => ({
  device: {} as Record<string, unknown>,
  after: { state: 'calling', callId: 'call-1' } as { state: string; callId: string | null },
}));

// The cost panel has its own tests; it reads costs from the carrier-portal API.
vi.mock('../../components/live-cost-panel', () => ({ LiveCostPanel: () => null }));
vi.mock('../hooks/use-softphone-device', () => ({
  useSoftphoneDevice: () => sp.device,
  getState: () => ({ call: sp.after }),
}));
vi.mock('../lib/softphone-api', () => ({
  softphoneApi: { calls: vi.fn(async () => ({ items: [], nextCursor: null })) },
}));
vi.mock('../components/audio-devices', () => ({ AudioDevices: () => null }));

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
  await screen.findByRole('combobox');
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

function makeDevice() {
  return {
    linkState: 'registered',
    micPermission: 'granted',
    micError: null,
    manualReconnectRequired: false,
    error: null,
    bootstrap: {
      emergencyNotice: 'Emergency calls are not supported.',
      numbers: [
        {
          id: 'b1',
          phoneNumberE164: '+18776524532',
          friendlyName: 'Toll-free',
          active: true,
          outboundEnabled: true,
          capabilitiesVoice: true,
        },
      ],
    },
    call: { state: 'none', direction: null, isMuted: false, notice: null, callId: null },
    init: vi.fn(),
    reconnect: vi.fn(),
    makeCall: vi.fn(async () => undefined),
    hangup: vi.fn(),
    toggleMute: vi.fn(),
    sendDtmf: vi.fn(),
  };
}

describe('BulkVS Dial page (shared Dial workspace)', () => {
  beforeEach(() => {
    window.localStorage.clear();
    stubWebRtc();
    sp.device = makeDevice();
  });

  it('has the Twilio page layout, the BulkVS caller ID, and its emergency notice', async () => {
    render(<BulkvsDialPage />);
    expect(screen.getByRole('heading', { name: 'Dial · BulkVS' })).toBeTruthy();
    expect(await screen.findByRole('combobox')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Sheet target' })).toBeTruthy();
    expect(screen.getByText(/Emergency calls are not supported/)).toBeTruthy();
  });

  it('dials through the softphone from the selected number', async () => {
    render(<BulkvsDialPage />);
    await dial('+1 312 555 0123');
    await waitFor(() =>
      expect(sp.device.makeCall).toHaveBeenCalledWith({
        phoneNumberId: 'b1',
        destination: '+13125550123',
        recordCall: false,
      }),
    );
  });
});
