import type { PstnCallDto, PstnNumberDto } from '@pstn-twilio/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render as renderBase, screen, waitFor } from '@testing-library/react';
import type { ReactElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { usePstnDevice } from '../hooks/use-pstn-device';

import { PstnSheetDialPage } from './pstn-sheet-dial';

/**
 * The Telnyx Dial page is the shared Dial workspace over the carrier's softphone: the same
 * sections and buttons as the Twilio page, dialling through the carrier, with the
 * carrier's own refusals.
 */

function render(ui: ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderBase(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

const pstn = vi.hoisted(() => ({
  numbers: [] as PstnNumberDto[],
  calls: [] as PstnCallDto[],
  call: { state: 'none', direction: null, callId: null } as {
    state: string;
    direction: 'INBOUND' | 'OUTBOUND' | null;
    callId: string | null;
  },
}));

// The cost panel has its own tests; it reads costs from the carrier-portal API.
vi.mock('../../components/live-cost-panel', () => ({ LiveCostPanel: () => null }));
vi.mock('react-router-dom', () => ({
  useParams: () => ({}),
  useSearchParams: () => [new URLSearchParams()],
  Link: ({ children }: { children: unknown }) => children,
}));

vi.mock('../../components/ai-agent-panel', () => ({ AiAgentPanel: () => null }));

vi.mock('../lib/pstn-api', () => ({
  pstnApi: () => ({
    numbers: vi.fn(async () => pstn.numbers),
    calls: vi.fn(async () => ({ items: pstn.calls, nextCursor: null })),
  }),
}));

vi.mock('../hooks/use-pstn-device', () => ({
  getPstnCall: () => pstn.call,
}));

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

const NUMBER = {
  id: 'n1',
  e164: '+13125550199',
  voice: true,
  active: true,
  outboundEnabled: true,
} as unknown as PstnNumberDto;

function outboundCall(over: Partial<PstnCallDto>): PstnCallDto {
  return {
    id: 'c1',
    direction: 'OUTBOUND',
    status: 'NO_ANSWER',
    fromE164: NUMBER.e164,
    toE164: '+13125550100',
    durationSeconds: 0,
    startedAt: new Date().toISOString(),
    answeredAt: null,
    ...over,
  } as unknown as PstnCallDto;
}

type Device = ReturnType<typeof usePstnDevice>;

function makeDevice(over: Partial<Device> = {}): Device {
  return {
    provider: 'TELNYX',
    deviceId: 'd1',
    linkState: 'registered',
    linkDetail: null,
    registrationExpiresAt: null,
    call: {
      state: 'none',
      direction: null,
      remoteNumber: null,
      callId: null,
      isMuted: false,
      isHeld: false,
      answeredAt: null,
      endedAt: null,
      notice: null,
      microphoneId: null,
    },
    numbers: [],
    health: null,
    error: null,
    starting: false,
    init: vi.fn(),
    dial: vi.fn(async () => {
      pstn.call = { state: 'calling', direction: 'OUTBOUND', callId: 'call-1' };
    }),
    answer: vi.fn(),
    decline: vi.fn(),
    hangup: vi.fn(),
    toggleMute: vi.fn(),
    toggleHold: vi.fn(),
    sendDtmf: vi.fn(),
    refresh: vi.fn(),
    ...over,
  } as unknown as Device;
}

describe('Telnyx Dial page (shared Dial workspace)', () => {
  beforeEach(() => {
    window.localStorage.clear();
    pstn.numbers = [NUMBER];
    pstn.calls = [];
    pstn.call = { state: 'none', direction: null, callId: null };
    Object.defineProperty(window, 'RTCPeerConnection', {
      value: function () {},
      configurable: true,
    });
    Object.defineProperty(navigator, 'mediaDevices', {
      value: { getUserMedia: vi.fn(async () => ({ getTracks: () => [] })) },
      configurable: true,
    });
  });

  it("shows the Twilio page's sections and buttons, with Twilio-only ones switched off", async () => {
    render(<PstnSheetDialPage provider="TELNYX" device={makeDevice()} />);
    expect(screen.getByRole('heading', { name: 'Dial · Telnyx' })).toBeTruthy();
    expect(await screen.findByRole('combobox')).toBeTruthy(); // caller ID picker
    for (const section of ['Device readiness', 'Outbound performance', 'Sheet target']) {
      expect(screen.getByRole('heading', { name: section })).toBeTruthy();
    }
    for (const name of ['Paste', 'Recall', 'Call', 'Mute', 'Hangup', 'Clear']) {
      expect(screen.getByRole('button', { name })).toBeTruthy();
    }
    expect((screen.getByRole('button', { name: 'No R2' }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect(
      (screen.getByRole('button', { name: 'Drop voicemail' }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(
      (screen.getByRole('switch', { name: /Record call/ }) as HTMLButtonElement).disabled,
    ).toBe(false);
  });

  it("computes Outbound performance from the carrier's own calls on this number", async () => {
    pstn.calls = [
      outboundCall({
        id: 'a',
        status: 'COMPLETED',
        answeredAt: new Date().toISOString(),
        durationSeconds: 90,
      }),
      outboundCall({ id: 'b', status: 'BUSY' }),
      outboundCall({ id: 'other-line', fromE164: '+13125550000', status: 'COMPLETED' }),
    ];
    render(<PstnSheetDialPage provider="TELNYX" device={makeDevice()} />);
    expect(await screen.findByText('50%')).toBeTruthy();
    expect(screen.getByText('1 answered')).toBeTruthy();
  });

  it('dials through the carrier from the selected caller ID, and records only when asked', async () => {
    const device = makeDevice();
    render(<PstnSheetDialPage provider="TELNYX" device={device} />);
    await screen.findByRole('combobox');
    const record = screen.getByRole('switch', { name: /Record call/ });
    // Off by default: the carrier pages never asked for recordings before.
    expect(record.getAttribute('aria-checked')).toBe('false');
    fireEvent.click(record);
    fireEvent.change(screen.getByLabelText('Destination (E.164)'), {
      target: { value: '+1 312 555 0123' },
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Call' }));
    });
    await waitFor(() =>
      expect(device.dial).toHaveBeenCalledWith({
        numberId: 'n1',
        destination: '+13125550123',
        recordCall: true,
      }),
    );
  });

  it("refuses a number the carrier's policy refuses, before dialling", async () => {
    const device = makeDevice();
    render(<PstnSheetDialPage provider="TELNYX" device={device} />);
    await screen.findByRole('combobox');
    fireEvent.change(screen.getByLabelText('Destination (E.164)'), {
      target: { value: '+1 900 555 0100' },
    });
    expect((screen.getByRole('button', { name: 'Call' }) as HTMLButtonElement).disabled).toBe(true);
    expect(device.dial).not.toHaveBeenCalled();
  });

  it("leaves a ringing incoming call to the portal's call bar", async () => {
    const device = makeDevice({
      call: { ...makeDevice().call, state: 'ringing', direction: 'INBOUND' },
    });
    render(<PstnSheetDialPage provider="TELNYX" device={device} />);
    await screen.findByRole('combobox');
    expect(screen.getByText(/No call\. Enter a number or press Next\./)).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Hangup' }) as HTMLButtonElement).disabled).toBe(
      true,
    );
  });
});
