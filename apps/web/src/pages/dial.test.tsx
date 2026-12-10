import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render as renderBase, screen, waitFor } from '@testing-library/react';
import type { ReactElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { api, ApiError } from '../lib/api-client';
import { watchRecordingDownload } from '../lib/recording-downloads';

import { DialPage } from './dial';

function render(ui: ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderBase(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

async function renderDial() {
  const view = render(<DialPage />);
  await screen.findByText(/Caller ID:/);
  return view;
}

const voiceMock = vi.hoisted(() => ({
  current: {
    ready: true,
    registered: true,
    incoming: null,
    active: false,
    connectionState: 'idle' as 'idle' | 'pending' | 'ringing' | 'open' | 'closed',
    identity: 'user_u1_number_pn1',
    error: null,
    isMuted: false,
    canSendDigits: false,
    callQuality: null,
    qualityWarnings: [] as string[],
    micPermission: 'granted' as const,
    browserSupported: true,
    init: vi.fn(),
    destroy: vi.fn(),
    accept: vi.fn(),
    reject: vi.fn(),
    hangup: vi.fn(),
    toggleMute: vi.fn(),
    sendDigits: vi.fn(),
    makeCall: vi.fn(),
  },
}));

// The cost panel has its own tests; it reads costs from the carrier-portal API.
vi.mock('../components/live-cost-panel', () => ({ LiveCostPanel: () => null }));
vi.mock('react-router-dom', () => ({
  useParams: () => ({ numberId: 'pn1' }),
  Link: ({ children }: { children: unknown }) => children,
}));

vi.mock('../components/ai-agent-panel', () => ({
  AiAgentPanel: () => null,
}));

vi.mock('../lib/recording-downloads', () => ({
  watchRecordingDownload: vi.fn(),
}));

// jsdom cannot record audio; tests opt in to a browser that can.
const browserRecordingMock = vi.hoisted(() => ({
  supported: false,
  record: vi.fn((_call: unknown, _meta: unknown) => true),
  setUploadSkipped: vi.fn((_skip: boolean) => undefined),
}));

vi.mock('../lib/browser-recordings', () => ({
  describeBrowserRecording: () => '',
  isBrowserRecordingSupported: () => browserRecordingMock.supported,
  isUploadSkipped: () => false,
  recordCallInBrowser: (call: unknown, meta: unknown) => browserRecordingMock.record(call, meta),
  setUploadSkipped: (skip: boolean) => browserRecordingMock.setUploadSkipped(skip),
  useBrowserRecordingStatus: () => null,
}));

vi.mock('../lib/realtime', () => ({
  getSocket: () => ({ on: vi.fn(), off: vi.fn() }),
}));

vi.mock('../hooks/use-voice-device', () => ({
  useVoiceDevice: () => voiceMock.current,
}));

vi.mock('../lib/api-client', () => {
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

function resetVoiceMock() {
  voiceMock.current = {
    ready: true,
    registered: true,
    incoming: null,
    active: false,
    connectionState: 'idle' as 'idle' | 'pending' | 'ringing' | 'open' | 'closed',
    identity: 'user_u1_number_pn1',
    error: null,
    isMuted: false,
    canSendDigits: false,
    callQuality: null,
    qualityWarnings: [] as string[],
    micPermission: 'granted',
    browserSupported: true,
    init: vi.fn(),
    destroy: vi.fn(),
    accept: vi.fn(),
    reject: vi.fn(),
    hangup: vi.fn(),
    toggleMute: vi.fn(),
    sendDigits: vi.fn(),
    makeCall: vi.fn(),
  };
}

describe('DialPage dialpad', () => {
  beforeEach(() => {
    resetVoiceMock();
    window.localStorage.removeItem('pstn-twilio.record-calls');
    window.localStorage.removeItem('pstn-twilio.twilio-backup');
    window.localStorage.removeItem('pstn-twilio.last-dialed');
    browserRecordingMock.supported = false;
    browserRecordingMock.record.mockClear();
    browserRecordingMock.setUploadSkipped.mockClear();
    for (const key of Object.keys(window.localStorage)) {
      if (key.startsWith('pstn-twilio.post-call.')) window.localStorage.removeItem(key);
    }
    vi.mocked(watchRecordingDownload).mockClear();
    vi.mocked(api.calls.lastDial).mockClear();
    vi.mocked(api.calls.lastDial).mockResolvedValue(null);
    vi.mocked(api.calls.lastDialed).mockClear();
    vi.mocked(api.calls.lastDialed).mockResolvedValue(null);
    vi.mocked(api.numbers.get).mockResolvedValue({
      phoneNumberE164: '+18776524532',
      country: 'US',
    } as never);
  });

  it('has a plus key for destination entry before a call', () => {
    render(<DialPage />);

    fireEvent.click(screen.getByRole('button', { name: '+' }));

    expect(screen.getByLabelText(/destination/i)).toHaveValue('+');
  });

  it('sends active-call keypad digits as DTMF instead of editing the destination', () => {
    voiceMock.current.active = true;
    voiceMock.current.connectionState = 'open';
    render(<DialPage />);

    fireEvent.click(screen.getByRole('button', { name: '5' }));
    fireEvent.click(screen.getByRole('button', { name: '+' }));

    expect(voiceMock.current.sendDigits).toHaveBeenCalledWith('5');
    expect(voiceMock.current.sendDigits).not.toHaveBeenCalledWith('+');
    expect(screen.getByText(/Tones:/)).toHaveTextContent('5');
    expect(screen.getByLabelText(/destination/i)).toHaveValue('5');
  });

  it('sends DTMF when the Twilio call can send digits even if active state is stale', () => {
    voiceMock.current.active = false;
    voiceMock.current.canSendDigits = true;
    voiceMock.current.connectionState = 'open';
    render(<DialPage />);

    fireEvent.click(screen.getByRole('button', { name: '8' }));
    fireEvent.keyDown(window, { key: '9' });

    expect(voiceMock.current.sendDigits).toHaveBeenCalledWith('8');
    expect(voiceMock.current.sendDigits).toHaveBeenCalledWith('9');
    expect(screen.getByText(/Tones:/)).toHaveTextContent('89');
    expect(screen.getByRole('button', { name: '+' })).toBeDisabled();
  });

  it('continues dialing when the optional last-dial lookup route is missing', async () => {
    vi.mocked(api.calls.lastDial).mockRejectedValue(
      new ApiError(404, 'Cannot GET /api/numbers/pn1/last-dial'),
    );
    await renderDial();

    fireEvent.change(screen.getByLabelText(/destination/i), {
      target: { value: '+12547024877' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Call' }));

    await waitFor(() =>
      expect(voiceMock.current.makeCall).toHaveBeenCalledWith(
        'pn1',
        '+12547024877',
        expect.objectContaining({ recordCall: true }),
      ),
    );
    expect(screen.queryByText(/Cannot GET/)).not.toBeInTheDocument();
  });

  it('keeps the dialer usable when the analytics payload has no status counts', async () => {
    // An older or truncated API response must not blank the page: the counters
    // are decoration, the dialler is what the user came for.
    vi.mocked(api.calls.outboundAnalytics).mockResolvedValue({
      windowDays: 30,
      since: '2026-11-05T00:00:00.000Z',
      generatedAt: '2026-12-05T00:00:00.000Z',
      totalCalls: 12,
      answeredCalls: 3,
      answerRatePercent: 25,
      averageDurationSeconds: 42,
      unsuccessfulCalls: 9,
      statusCounts: undefined,
    } as never);
    await renderDial();

    expect(await screen.findByText(/0 no answer · 0 busy/)).toBeInTheDocument();
    expect(screen.queryByText(/Something went wrong/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Call' })).toBeInTheDocument();
  });

  it('checks the last-dial endpoint before starting an outbound call', async () => {
    await renderDial();

    fireEvent.change(screen.getByLabelText(/destination/i), {
      target: { value: '+12547024877' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Call' }));

    await waitFor(() =>
      expect(voiceMock.current.makeCall).toHaveBeenCalledWith(
        'pn1',
        '+12547024877',
        expect.objectContaining({ recordCall: true }),
      ),
    );
    expect(api.calls.lastDial).toHaveBeenCalledWith('pn1', '+12547024877');
  });

  it('does not initiate a repeated outbound call when the user chooses no', async () => {
    vi.mocked(api.calls.lastDial).mockResolvedValue({
      callId: 'c1',
      destinationNumber: '+15304419961',
      lastDialedAt: '2026-06-07T18:31:57.652Z',
    });
    await renderDial();

    fireEvent.change(screen.getByLabelText(/destination/i), { target: { value: '5304419961' } });
    fireEvent.click(screen.getByRole('button', { name: 'Call' }));

    expect(await screen.findByRole('dialog')).toHaveTextContent('Warning: number dialed before');
    expect(screen.getByRole('dialog')).toHaveTextContent('+1 (530) 441-9961');
    expect(screen.getByRole('dialog')).toHaveTextContent(
      new Date('2026-06-07T18:31:57.652Z').toLocaleString(),
    );
    fireEvent.click(screen.getByRole('button', { name: 'No' }));

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(voiceMock.current.makeCall).not.toHaveBeenCalled();
  });

  it('records by default and starts the automatic download for the connected call', async () => {
    const prepared = {
      outboundIntentId: 'intent1',
      selectedNumberId: 'pn1',
      selectedCallerId: '+15552222222',
      destinationNumber: '+12547024877',
      identity: 'user_u1_number_pn1',
      expiresAt: '2026-09-14T12:02:00.000Z',
      recordCall: true,
    };
    voiceMock.current.makeCall = vi.fn(async (_numberId, _destination, options) => {
      options?.onPrepared?.(prepared);
      return { on: vi.fn() };
    });
    await renderDial();

    expect(screen.getByRole('switch', { name: /record call/i })).toBeChecked();
    fireEvent.change(screen.getByLabelText(/destination/i), {
      target: { value: '+12547024877' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Call' }));

    await waitFor(() =>
      expect(watchRecordingDownload).toHaveBeenCalledWith({
        outboundIntentId: 'intent1',
        numberId: 'pn1',
        destination: '+12547024877',
        intentExpiresAt: '2026-09-14T12:02:00.000Z',
      }),
    );
  });

  it('places an unrecorded call when recording is toggled off and remembers the choice', async () => {
    const view = await renderDial();

    fireEvent.click(screen.getByRole('switch', { name: /record call/i }));
    expect(screen.getByRole('switch', { name: /record call/i })).not.toBeChecked();
    expect(screen.getByText('The call will not be recorded.')).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText(/destination/i), {
      target: { value: '+12547024877' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Call' }));

    await waitFor(() =>
      expect(voiceMock.current.makeCall).toHaveBeenCalledWith(
        'pn1',
        '+12547024877',
        expect.objectContaining({ recordCall: false }),
      ),
    );
    expect(watchRecordingDownload).not.toHaveBeenCalled();

    view.unmount();
    render(<DialPage />);
    expect(screen.getByRole('switch', { name: /record call/i })).not.toBeChecked();
  });

  it('does not start a download when the call fails to connect', async () => {
    voiceMock.current.makeCall = vi.fn(async (_numberId, _destination, options) => {
      options?.onPrepared?.({
        outboundIntentId: 'intent1',
        selectedNumberId: 'pn1',
        selectedCallerId: '+15552222222',
        destinationNumber: '+12547024877',
        identity: 'user_u1_number_pn1',
        expiresAt: '2026-09-14T12:02:00.000Z',
        recordCall: true,
      });
      return null;
    });
    await renderDial();

    fireEvent.change(screen.getByLabelText(/destination/i), {
      target: { value: '+12547024877' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Call' }));

    await waitFor(() => expect(voiceMock.current.makeCall).toHaveBeenCalled());
    expect(watchRecordingDownload).not.toHaveBeenCalled();
  });

  describe('in a browser that can record calls', () => {
    const CALL_SID = 'CA0123456789abcdef0123456789abcdef';
    const prepared = (recordCall: boolean) => ({
      outboundIntentId: 'intent1',
      selectedNumberId: 'pn1',
      selectedCallerId: '+15552222222',
      destinationNumber: '+12547024877',
      identity: 'user_u1_number_pn1',
      expiresAt: '2026-09-14T12:02:00.000Z',
      recordCall,
    });

    beforeEach(() => {
      browserRecordingMock.supported = true;
      vi.mocked(api.recordings.startTwilioBackup).mockClear();
    });

    async function placeCall() {
      fireEvent.change(screen.getByLabelText(/destination/i), {
        target: { value: '+12547024877' },
      });
      fireEvent.click(screen.getByRole('button', { name: 'Call' }));
      await waitFor(() => expect(voiceMock.current.makeCall).toHaveBeenCalled());
    }

    it('records in the browser and keeps a Twilio backup without downloading it twice', async () => {
      const call = { on: vi.fn(), parameters: { CallSid: CALL_SID } };
      voiceMock.current.makeCall = vi.fn(async (_numberId, _destination, options) => {
        options?.onPrepared?.(prepared(true));
        return call;
      });
      await renderDial();

      expect(screen.getByRole('switch', { name: /twilio backup copy/i })).toBeChecked();
      await placeCall();

      expect(voiceMock.current.makeCall).toHaveBeenCalledWith(
        'pn1',
        '+12547024877',
        expect.objectContaining({ recordCall: true }),
      );
      await waitFor(() =>
        expect(browserRecordingMock.record).toHaveBeenCalledWith(call, {
          direction: 'outbound',
          counterpart: '+12547024877',
          numberId: 'pn1',
          outboundIntentId: 'intent1',
        }),
      );
      expect(watchRecordingDownload).not.toHaveBeenCalled();
    });

    it('leaves Twilio out when the backup copy is off, and remembers it', async () => {
      voiceMock.current.makeCall = vi.fn(async (_numberId, _destination, options) => {
        options?.onPrepared?.(prepared(false));
        return { on: vi.fn() };
      });
      const view = await renderDial();

      fireEvent.click(screen.getByRole('switch', { name: /twilio backup copy/i }));
      await placeCall();

      expect(voiceMock.current.makeCall).toHaveBeenCalledWith(
        'pn1',
        '+12547024877',
        expect.objectContaining({ recordCall: false }),
      );
      await waitFor(() => expect(browserRecordingMock.record).toHaveBeenCalled());

      view.unmount();
      await renderDial();
      expect(screen.getByRole('switch', { name: /twilio backup copy/i })).not.toBeChecked();
    });

    it('backs up a live call on Twilio when asked', async () => {
      voiceMock.current.makeCall = vi.fn(async (_numberId, _destination, options) => {
        options?.onPrepared?.(prepared(false));
        return { on: vi.fn(), parameters: { CallSid: CALL_SID } };
      });
      window.localStorage.setItem('pstn-twilio.twilio-backup', 'false');
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const page = () => (
        <QueryClientProvider client={client}>
          <DialPage />
        </QueryClientProvider>
      );
      const view = renderBase(page());
      await screen.findByText(/Caller ID:/);
      await placeCall();

      voiceMock.current = { ...voiceMock.current, active: true, connectionState: 'open' };
      view.rerender(page());
      fireEvent.click(await screen.findByRole('button', { name: 'Back up this call' }));

      await waitFor(() => expect(api.recordings.startTwilioBackup).toHaveBeenCalledWith(CALL_SID));
      expect(await screen.findByText('Twilio is also recording this call.')).toBeInTheDocument();
    });

    it('keeps a live call out of R2 when No R2 is switched on, then switches it off', async () => {
      voiceMock.current.makeCall = vi.fn(async (_numberId, _destination, options) => {
        options?.onPrepared?.(prepared(false));
        return { on: vi.fn(), parameters: { CallSid: CALL_SID } };
      });
      window.localStorage.setItem('pstn-twilio.twilio-backup', 'false');
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const page = () => (
        <QueryClientProvider client={client}>
          <DialPage />
        </QueryClientProvider>
      );
      const view = renderBase(page());
      await screen.findByText(/Caller ID:/);
      await placeCall();
      voiceMock.current = { ...voiceMock.current, active: true, connectionState: 'open' };
      view.rerender(page());

      const noR2 = screen.getByRole('button', { name: 'No R2' });
      expect(screen.getByRole('button', { name: 'Paste' })).toBeDisabled();
      expect(noR2).toHaveAttribute('aria-pressed', 'false');
      fireEvent.click(noR2);

      expect(browserRecordingMock.setUploadSkipped).toHaveBeenCalledWith(true);
      expect(noR2).toHaveAttribute('aria-pressed', 'true');
      expect(noR2).toHaveClass('bg-amber-400');
      expect(
        screen.getByText(
          'Recording in this browser. No R2 is on, so the recording is deleted when the call ends.',
        ),
      ).toBeInTheDocument();
      // A Twilio backup would put the call in R2 after all.
      expect(screen.getByRole('button', { name: 'Back up this call' })).toBeDisabled();

      voiceMock.current = { ...voiceMock.current, active: false, connectionState: 'closed' };
      view.rerender(page());

      await waitFor(() =>
        expect(screen.getByRole('button', { name: 'No R2' })).toHaveAttribute(
          'aria-pressed',
          'false',
        ),
      );
      expect(screen.getByRole('button', { name: 'No R2' })).not.toHaveClass('bg-amber-400');
      // Only the switch goes off: the call that just ended stays out of R2.
      expect(browserRecordingMock.setUploadSkipped).toHaveBeenCalledTimes(1);
    });

    it('keeps the next call out of R2, Twilio backup included, when No R2 is on before it', async () => {
      const call = { on: vi.fn(), parameters: { CallSid: CALL_SID } };
      voiceMock.current.makeCall = vi.fn(async (_numberId, _destination, options) => {
        options?.onPrepared?.(prepared(false));
        return call;
      });
      await renderDial();
      expect(screen.getByRole('switch', { name: /twilio backup copy/i })).toBeChecked();

      fireEvent.click(screen.getByRole('button', { name: 'No R2' }));
      expect(
        screen.getByText("No R2 is on: the next call's recording is deleted when it ends."),
      ).toBeInTheDocument();
      expect(screen.getByText('Not for the next call: No R2 is on.')).toBeInTheDocument();
      browserRecordingMock.setUploadSkipped.mockClear();
      await placeCall();

      // Every Twilio recording is archived to R2, so Twilio does not record.
      expect(voiceMock.current.makeCall).toHaveBeenCalledWith(
        'pn1',
        '+12547024877',
        expect.objectContaining({ recordCall: false }),
      );
      await waitFor(() => expect(browserRecordingMock.setUploadSkipped).toHaveBeenCalledWith(true));
      expect(browserRecordingMock.record).toHaveBeenCalledWith(call, expect.anything());
      // Applied once the recording is set up, or it would reach nothing.
      expect(browserRecordingMock.setUploadSkipped.mock.invocationCallOrder[0]).toBeGreaterThan(
        browserRecordingMock.record.mock.invocationCallOrder[0]!,
      );
    });

    it('keeps an incoming call answered while No R2 is on out of R2', async () => {
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const page = () => (
        <QueryClientProvider client={client}>
          <DialPage />
        </QueryClientProvider>
      );
      const view = renderBase(page());
      await screen.findByText(/Caller ID:/);
      fireEvent.click(screen.getByRole('button', { name: 'No R2' }));
      browserRecordingMock.setUploadSkipped.mockClear();

      voiceMock.current = { ...voiceMock.current, active: true, connectionState: 'open' };
      view.rerender(page());

      expect(browserRecordingMock.setUploadSkipped).toHaveBeenCalledWith(true);
      expect(screen.getByRole('button', { name: 'No R2' })).toHaveAttribute('aria-pressed', 'true');
    });

    describe('Drop voicemail', () => {
      function renderLive() {
        voiceMock.current.makeCall = vi.fn(async (_numberId, _destination, options) => {
          options?.onPrepared?.(prepared(false));
          return { on: vi.fn(), parameters: { CallSid: CALL_SID } };
        });
        const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
        const page = () => (
          <QueryClientProvider client={client}>
            <DialPage />
          </QueryClientProvider>
        );
        const view = renderBase(page());
        return {
          async goLive() {
            await screen.findByText(/Caller ID:/);
            await placeCall();
            voiceMock.current = { ...voiceMock.current, active: true, connectionState: 'open' };
            view.rerender(page());
          },
        };
      }

      beforeEach(() => {
        vi.mocked(api.voicemailDrop.get).mockResolvedValue({
          durationMs: 23_000,
          updatedAt: '2026-11-16T10:00:00.000Z',
        });
        vi.mocked(api.voicemailDrop.drop).mockReset();
      });

      it('drops the recorded message and ends the call', async () => {
        vi.mocked(api.voicemailDrop.drop).mockResolvedValue({
          calleeCallSid: 'CAfedcba9876543210fedcba9876543210',
          durationMs: 23_000,
        });
        await renderLive().goLive();

        const drop = await screen.findByRole('button', { name: 'Drop voicemail' });
        await waitFor(() => expect(drop).toBeEnabled());
        fireEvent.click(drop);

        await waitFor(() => expect(api.voicemailDrop.drop).toHaveBeenCalledWith(CALL_SID));
        await waitFor(() => expect(voiceMock.current.hangup).toHaveBeenCalled());
        // Muted first, so the user's own audio stays out of their voicemail.
        expect(voiceMock.current.toggleMute).toHaveBeenCalledTimes(1);
        expect(voiceMock.current.toggleMute.mock.invocationCallOrder[0]).toBeLessThan(
          vi.mocked(api.voicemailDrop.drop).mock.invocationCallOrder[0]!,
        );
        expect(
          await screen.findByText(
            'Voicemail dropped: your 0:23 message is playing into their mailbox.',
          ),
        ).toBeInTheDocument();
      });

      it('keeps the call up and unmuted when the drop fails', async () => {
        vi.mocked(api.voicemailDrop.drop).mockRejectedValue(
          new Error(
            'Nobody has answered yet. Wait for the voicemail greeting and the beep, then drop.',
          ),
        );
        await renderLive().goLive();

        const drop = await screen.findByRole('button', { name: 'Drop voicemail' });
        await waitFor(() => expect(drop).toBeEnabled());
        fireEvent.click(drop);

        expect(await screen.findByText(/Nobody has answered yet/)).toBeInTheDocument();
        expect(voiceMock.current.hangup).not.toHaveBeenCalled();
        expect(voiceMock.current.toggleMute).toHaveBeenCalledTimes(2);
      });

      it('stays off until a message is recorded', async () => {
        vi.mocked(api.voicemailDrop.get).mockResolvedValue(null);
        await renderLive().goLive();

        expect(
          await screen.findByText(/Drop voicemail needs a recorded message/),
        ).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Drop voicemail' })).toBeDisabled();
      });

      it('stays off on a call this page did not place', async () => {
        voiceMock.current = { ...voiceMock.current, active: true, connectionState: 'open' };
        render(<DialPage />);
        await screen.findByText(/Caller ID:/);
        await waitFor(() => expect(api.voicemailDrop.get).toHaveBeenCalled());

        expect(screen.getByRole('button', { name: 'Drop voicemail' })).toBeDisabled();
      });
    });
  });

  it('locks the recording toggle during a call', () => {
    voiceMock.current.active = true;
    voiceMock.current.connectionState = 'open';
    render(<DialPage />);

    expect(screen.getByRole('switch', { name: /record call/i })).toBeDisabled();
    expect(screen.getByText('Changes apply to your next call.')).toBeInTheDocument();
  });

  it('initiates a repeated outbound call when the user chooses yes', async () => {
    vi.mocked(api.calls.lastDial).mockResolvedValue({
      callId: 'c1',
      destinationNumber: '+15304419961',
      lastDialedAt: '2026-06-07T18:31:57.652Z',
    });
    await renderDial();

    fireEvent.change(screen.getByLabelText(/destination/i), { target: { value: '5304419961' } });
    fireEvent.click(screen.getByRole('button', { name: 'Call' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Yes' }));

    await waitFor(() =>
      expect(voiceMock.current.makeCall).toHaveBeenCalledWith(
        'pn1',
        '+15304419961',
        expect.objectContaining({ recordCall: true }),
      ),
    );
    expect(api.calls.lastDial).toHaveBeenCalledTimes(1);
  });

  it('pastes a UK listing and calls immediately without a repeat-call lookup', async () => {
    vi.mocked(api.numbers.get).mockResolvedValue({
      phoneNumberE164: '+447458904436',
      country: 'GB',
    } as never);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { readText: vi.fn().mockResolvedValue('London studio\n020 7946 0018') },
    });
    await renderDial();
    fireEvent.click(screen.getByRole('button', { name: 'Paste' }));
    await waitFor(() =>
      expect(voiceMock.current.makeCall).toHaveBeenCalledWith(
        'pn1',
        '+442079460018',
        expect.objectContaining({ recordCall: true }),
      ),
    );
    expect(screen.getByLabelText(/destination/i)).toHaveValue('+442079460018');
    expect(api.calls.lastDial).not.toHaveBeenCalled();
  });

  it('direct UK paste starts one call even with rapid repeated paste events', async () => {
    vi.mocked(api.numbers.get).mockResolvedValue({
      phoneNumberE164: '+447458904436',
      country: 'GB',
    } as never);
    let finish!: () => void;
    voiceMock.current.makeCall.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    await renderDial();
    const pasted = { clipboardData: { getData: () => '+44 (0)20 7946 0018' } };
    fireEvent.paste(screen.getByLabelText(/destination/i), pasted);
    fireEvent.paste(screen.getByLabelText(/destination/i), pasted);
    expect(voiceMock.current.makeCall).toHaveBeenCalledTimes(1);
    expect(screen.getByLabelText(/destination/i)).toHaveValue('+442079460018');
    await act(async () => finish());
  });

  it('leaves invalid UK clipboard text undialed', async () => {
    vi.mocked(api.numbers.get).mockResolvedValue({
      phoneNumberE164: '+447458904436',
      country: 'GB',
    } as never);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { readText: vi.fn().mockResolvedValue('22 High Street SW1A 1AA') },
    });
    await renderDial();
    fireEvent.click(screen.getByRole('button', { name: 'Paste' }));
    await screen.findByText(/Copy one complete UK phone number/);
    expect(voiceMock.current.makeCall).not.toHaveBeenCalled();
  });

  it('waits for the selected number country before enabling Paste', () => {
    vi.mocked(api.numbers.get).mockReturnValue(new Promise(() => {}));
    render(<DialPage />);
    expect(screen.getByRole('button', { name: 'Paste' })).toBeDisabled();
  });

  describe('Recall', () => {
    it('dials the last number this line called, with no lookup in between', async () => {
      window.localStorage.setItem(
        'pstn-twilio.last-dialed',
        JSON.stringify({
          callId: '',
          destinationNumber: '+15125550101',
          lastDialedAt: '2026-11-02T09:15:00.000Z',
        }),
      );
      await renderDial();

      fireEvent.click(screen.getByRole('button', { name: /^Recall/ }));

      await waitFor(() =>
        expect(voiceMock.current.makeCall).toHaveBeenCalledWith(
          'pn1',
          '+15125550101',
          expect.anything(),
        ),
      );
      // Deliberate redial: no "you called this before" question, no API wait.
      expect(api.calls.lastDial).not.toHaveBeenCalled();
      expect(screen.getByLabelText(/destination/i)).toHaveValue('+15125550101');
      expect(screen.getByText(/the last number this line called/)).toBeInTheDocument();
    });

    it('fills in the last number from the call log on a fresh browser', async () => {
      vi.mocked(api.calls.lastDialed).mockResolvedValue({
        callId: 'c9',
        destinationNumber: '+15125550102',
        lastDialedAt: '2026-11-02T09:20:00.000Z',
      });
      await renderDial();

      const recall = await screen.findByRole('button', { name: 'Recall +1 (512) 555-0102' });
      await waitFor(() => expect(recall).toBeEnabled());
      fireEvent.click(recall);

      await waitFor(() =>
        expect(voiceMock.current.makeCall).toHaveBeenCalledWith(
          'pn1',
          '+15125550102',
          expect.anything(),
        ),
      );
    });

    it('stays disabled until something has been dialled', async () => {
      await renderDial();
      await waitFor(() => expect(api.calls.lastDialed).toHaveBeenCalled());
      expect(screen.getByRole('button', { name: 'Recall' })).toBeDisabled();
    });
  });

  const pushResult = {
    spreadsheetId: 'ss1',
    sheetTitle: 'Texas',
    rowIndex: 7,
    duplicateRows: [],
    cellValue: 'Not interested, Voicemail, from: 8776524532, time: 9:45am on a Friday',
    timeZone: 'America/Chicago',
    timeZoneSource: 'zip' as const,
    emailStatus: 'PENDING' as const,
    emailTo: 'info@dojo.com',
    emailTemplate: 'not-interested',
    emailDueAt: '2026-10-02T14:45:00.000Z',
    emailNote: null,
  };

  function dialHarness() {
    window.localStorage.setItem('pstn-twilio.sheets.spreadsheetId', 'ss1');
    window.localStorage.setItem('pstn-twilio.sheets.sheetTitle', 'Texas');
    vi.mocked(api.sheets.push).mockReset();
    vi.mocked(api.sheets.push).mockResolvedValue(pushResult as never);
    voiceMock.current.makeCall = vi.fn(async () => ({ on: vi.fn() }));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const page = () => (
      <QueryClientProvider client={client}>
        <DialPage />
      </QueryClientProvider>
    );
    const view = renderBase(page());
    let calls = 0;
    return {
      view,
      page,
      async call(number: string) {
        calls += 1;
        fireEvent.change(screen.getByLabelText(/destination/i), { target: { value: number } });
        fireEvent.click(screen.getByRole('button', { name: 'Call' }));
        await waitFor(() => expect(voiceMock.current.makeCall).toHaveBeenCalledTimes(calls));
        voiceMock.current = { ...voiceMock.current, active: true, connectionState: 'open' };
        view.rerender(page());
      },
      hangUp() {
        voiceMock.current = { ...voiceMock.current, active: false, connectionState: 'closed' };
        view.rerender(page());
      },
    };
  }

  it('opens the status panel when a call starts and publishes a status as it is chosen', async () => {
    const dial = dialHarness();
    await screen.findByText(/Caller ID:/);

    await dial.call('+12547024877');
    // Notes can be taken during the call; publishing waits for the hangup time.
    const panel = await screen.findByRole('region', { name: /post-call status/i });
    expect(panel).toHaveTextContent('2547024877');
    expect(panel).toHaveTextContent(/in progress/i);
    fireEvent.click(screen.getByRole('button', { name: 'Voicemail' }));
    expect(api.sheets.push).not.toHaveBeenCalled();

    dial.hangUp();
    // Its statuses are published as they are chosen, with no button to press.
    // Pick Voicemail, then Not interested, then unpick and re-pick Voicemail: it
    // moves last, and the last choice is the one that ends up in the cell.
    fireEvent.click(screen.getByRole('button', { name: 'Not interested' }));
    fireEvent.click(screen.getByRole('button', { name: 'Voicemail' }));
    fireEvent.click(screen.getByRole('button', { name: 'Voicemail' }));

    await waitFor(() =>
      expect(api.sheets.push).toHaveBeenLastCalledWith(
        expect.objectContaining({
          spreadsheetId: 'ss1',
          sheetTitle: 'Texas',
          orderedTags: ['Not interested', 'Voicemail'],
          destinationE164: '+12547024877',
          callerE164: '+18776524532',
        }),
      ),
    );
    expect(await screen.findByText(/Row 7 of Texas updated/)).toBeInTheDocument();
    expect(screen.getByText(/tap another status to overwrite/i)).toBeInTheDocument();
  });

  it('calls the sheet rows in order, and Next during a call hangs up first', async () => {
    vi.mocked(api.sheets.dialList).mockResolvedValueOnce({
      sheetTitle: 'Texas',
      phoneColumn: 'G',
      rows: [
        { row: 2, name: 'Tiger Dojo', phone: '(512) 555-0101', status: '' },
        { row: 3, name: 'Dragon BJJ', phone: '512-555-0102', status: '' },
      ],
    });
    window.localStorage.removeItem('pstn-twilio.sheet-dialer.position:ss1:Texas');
    const dial = dialHarness();
    await screen.findByText(/Caller ID:/);
    await screen.findByRole('list', { name: 'Phone numbers in Texas' });

    fireEvent.click(screen.getByRole('button', { name: 'Start' }));
    await waitFor(() =>
      expect(voiceMock.current.makeCall).toHaveBeenCalledWith(
        'pn1',
        '+15125550101',
        expect.anything(),
      ),
    );
    expect(screen.getByLabelText(/destination/i)).toHaveValue('+15125550101');
    voiceMock.current = { ...voiceMock.current, active: true, connectionState: 'open' };
    dial.view.rerender(dial.page());

    fireEvent.click(screen.getByRole('button', { name: /^Hang up and call next/ }));
    expect(voiceMock.current.hangup).toHaveBeenCalledTimes(1);
    expect(voiceMock.current.makeCall).toHaveBeenCalledTimes(1);

    dial.hangUp();
    await waitFor(() =>
      expect(voiceMock.current.makeCall).toHaveBeenLastCalledWith(
        'pn1',
        '+15125550102',
        expect.anything(),
      ),
    );
    // The first call's status panel stays open for its statuses.
    expect(screen.getAllByRole('region', { name: /post-call status/i }).length).toBeGreaterThan(0);
  });

  it('keeps notes typed during the next call through its hangup', async () => {
    const dial = dialHarness();
    await screen.findByText(/Caller ID:/);

    // Call one: choose its status.
    await dial.call('+12547024877');
    dial.hangUp();
    fireEvent.click(await screen.findByRole('button', { name: 'Voicemail' }));
    expect(await screen.findByText(/Row 7 of Texas updated/)).toBeInTheDocument();

    // Call two: take notes while it rings, then hang up.
    await dial.call('+12145550123');
    const during = await screen.findByRole('region', { name: /post-call status/i });
    expect(during).toHaveTextContent('2145550123');
    fireEvent.change(screen.getByLabelText(/custom explanation/i), {
      target: { value: 'owner is Coach Mike' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Has a receptionist' }));
    dial.hangUp();

    const after = screen.getByRole('region', { name: /post-call status/i });
    expect(after).toHaveTextContent('2145550123');
    expect(screen.getByLabelText(/custom explanation/i)).toHaveValue('owner is Coach Mike');
    // The status chosen mid-call is published with the note when the call ends.
    await waitFor(() =>
      expect(api.sheets.push).toHaveBeenLastCalledWith(
        expect.objectContaining({
          destinationE164: '+12145550123',
          orderedTags: ['Has a receptionist'],
          customNote: 'owner is Coach Mike',
        }),
      ),
    );
  });

  it('keeps an unpushed panel next to the next call and restores drafts after a reload', async () => {
    const dial = dialHarness();
    await screen.findByText(/Caller ID:/);

    await dial.call('+12547024877');
    dial.hangUp();
    fireEvent.change(await screen.findByLabelText(/custom explanation/i), {
      target: { value: 'call back Tuesday' },
    });

    await dial.call('+12145550123');
    const panels = screen.getAllByRole('region', { name: /post-call status/i });
    expect(panels).toHaveLength(2);
    expect(panels[0]).toHaveTextContent('2145550123');
    expect(panels[1]).toHaveTextContent('2547024877');
    dial.hangUp();

    // Chrome on Android can discard and reload the tab while the user is in Sheets.
    dial.view.unmount();
    resetVoiceMock();
    dialHarness();
    await screen.findByText(/Caller ID:/);
    const restored = screen.getAllByRole('region', { name: /post-call status/i });
    expect(restored).toHaveLength(2);
    expect(screen.getAllByLabelText(/custom explanation/i)[1]).toHaveValue('call back Tuesday');
  });
});
