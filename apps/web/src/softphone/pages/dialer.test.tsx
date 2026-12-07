/**
 * The Dial page against mocked SIP sessions and a mocked API. A green run here
 * means the page reacts correctly to the runtime; it says nothing about whether
 * FreeSWITCH accepts a registration or a carrier connects a call.
 */
import type { SoftphoneCallDto } from '@pstn-twilio/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../../lib/api-client';
import { useAuthStore } from '../../lib/auth-store';
import {
  getState,
  initSoftphone,
  resetSoftphoneRuntimeForTests,
} from '../hooks/use-softphone-device';
import { resetRingbackForTests } from '../lib/ringback';
import { SoftphoneApp } from '../softphone-app';
import {
  BOOTSTRAP_READY,
  PREPARED,
  credentials,
  fakeCall,
  fakeTransport,
  grantMicrophone,
  type FakeCall,
  type FakeTransport,
} from '../test/fakes';

import { DialerPage } from './dialer';

vi.mock('../lib/softphone-api', () => ({
  softphoneApi: {
    bootstrap: vi.fn(),
    enrollDevice: vi.fn(),
    issueCredential: vi.fn(),
    prepareOutbound: vi.fn(),
    calls: vi.fn(),
    contacts: vi.fn(),
    recordings: vi.fn(async () => []),
    devices: vi.fn(async () => []),
    diagnostics: vi.fn(),
    providerStatus: vi.fn(),
  },
}));

const socketHandlers = new Map<string, Set<(payload: unknown) => void>>();
vi.mock('../../lib/realtime', () => ({
  getSocket: () => ({
    on: (event: string, handler: (payload: unknown) => void) => {
      if (!socketHandlers.has(event)) socketHandlers.set(event, new Set());
      socketHandlers.get(event)!.add(handler);
    },
    off: (event: string, handler: (payload: unknown) => void) => {
      socketHandlers.get(event)?.delete(handler);
    },
  }),
  closeSocket: () => undefined,
  refreshSocketAuth: () => undefined,
}));

const { softphoneApi } = await import('../lib/softphone-api');

let call: FakeCall;
let transport: FakeTransport;

function callRecord(overrides: Partial<SoftphoneCallDto> = {}): SoftphoneCallDto {
  return {
    id: 'c1',
    provider: 'FREESWITCH',
    providerCallId: 'p1',
    direction: 'OUTBOUND',
    status: 'COMPLETED',
    fromE164: '+16672206726',
    toE164: '+13105550142',
    destinationE164: '+13105550142',
    selectedCallerId: '+16672206726',
    deviceId: 'device-abcdefgh',
    answeringDeviceId: null,
    handledBy: 'browser',
    hangupCause: 'NORMAL_CLEARING',
    sipResponseCode: null,
    errorDetail: null,
    durationSeconds: 125,
    billableSeconds: 125,
    startedAt: '2026-12-07T14:00:00.000Z',
    answeredAt: '2026-12-07T14:00:05.000Z',
    endedAt: '2026-12-07T14:02:10.000Z',
    createdAt: '2026-12-07T14:00:00.000Z',
    phoneNumberId: BOOTSTRAP_READY.numbers[0]!.id,
    hasRecording: false,
    recordingReady: false,
    outcomeNotice: null,
    ...overrides,
  };
}

async function startDevice(): Promise<void> {
  await act(async () => {
    await initSoftphone({ transportFactory: () => transport });
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
  });
}

function renderDialer() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/softphone/dial']}>
        <DialerPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

function destinationField(): HTMLInputElement {
  return screen.getByLabelText('Number to call');
}

function callButton(): HTMLButtonElement {
  return screen.getByRole('button', { name: /^✆? ?Call$/ });
}

beforeEach(() => {
  resetSoftphoneRuntimeForTests();
  resetRingbackForTests();
  vi.clearAllMocks();
  socketHandlers.clear();
  call = fakeCall();
  transport = fakeTransport(call);
  grantMicrophone();
  vi.mocked(softphoneApi.bootstrap).mockResolvedValue(BOOTSTRAP_READY);
  vi.mocked(softphoneApi.enrollDevice).mockResolvedValue({} as never);
  vi.mocked(softphoneApi.issueCredential).mockResolvedValue(credentials());
  vi.mocked(softphoneApi.prepareOutbound).mockResolvedValue(PREPARED);
  vi.mocked(softphoneApi.calls).mockResolvedValue({ items: [], nextCursor: null });
  vi.mocked(softphoneApi.contacts).mockResolvedValue([]);
  HTMLMediaElement.prototype.play = vi.fn(async () => undefined);
  HTMLMediaElement.prototype.pause = vi.fn();
  useAuthStore.setState({
    user: {
      id: 'u1',
      email: 'operator@example.com',
      role: 'OPERATOR',
      createdAt: '2026-01-01T00:00:00.000Z',
      lastLoginAt: null,
    },
  });
});

afterEach(() => {
  resetSoftphoneRuntimeForTests();
});

describe('number entry', () => {
  it('builds the number from the keypad, deletes and clears', async () => {
    await startDevice();
    renderDialer();
    for (const key of ['2', '1', '2']) {
      fireEvent.click(screen.getByRole('button', { name: new RegExp(`^${key}( [A-Z]+)?$`) }));
    }
    expect(destinationField().value).toBe('212');
    fireEvent.click(screen.getByRole('button', { name: 'Delete last digit' }));
    expect(destinationField().value).toBe('21');
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    expect(destinationField().value).toBe('');
  });

  it('takes digits, Backspace and Enter from the keyboard', async () => {
    await startDevice();
    renderDialer();
    for (const key of '2125550199') fireEvent.keyDown(window, { key });
    expect(destinationField().value).toBe('2125550199');
    fireEvent.keyDown(window, { key: 'Backspace' });
    expect(destinationField().value).toBe('212555019');
    fireEvent.keyDown(window, { key: '9' });
    await act(async () => {
      fireEvent.keyDown(window, { key: 'Enter' });
    });
    expect(softphoneApi.prepareOutbound).toHaveBeenCalledTimes(1);
  });

  it('accepts a pasted number and shows what will be dialled without rewriting it', async () => {
    await startDevice();
    renderDialer();
    fireEvent.change(destinationField(), { target: { value: '(212) 555-0199' } });
    expect(destinationField().value).toBe('(212) 555-0199');
    expect(screen.getByTestId('dial-verdict')).toHaveTextContent('Will dial +1 (212) 555-0199');
  });

  it('refuses emergency and international numbers before anything is sent', async () => {
    await startDevice();
    renderDialer();
    fireEvent.change(destinationField(), { target: { value: '911' } });
    expect(screen.getByTestId('dial-verdict')).toHaveTextContent(/emergency/i);
    expect(callButton()).toBeDisabled();

    fireEvent.change(destinationField(), { target: { value: '+43 1 234 5678' } });
    expect(callButton()).toBeDisabled();
    fireEvent.click(callButton());
    expect(softphoneApi.prepareOutbound).not.toHaveBeenCalled();
  });
});

describe('device state on the page', () => {
  it('shows each status axis from the SIP stack', async () => {
    await startDevice();
    renderDialer();
    expect(screen.getByTestId('status-registration')).toHaveTextContent('Registered');
    expect(screen.getByTestId('status-socket')).toHaveTextContent('Connected');
    expect(screen.getByTestId('status-microphone')).toHaveTextContent('Available');
    expect(screen.getByTestId('status-call')).toHaveTextContent('Idle');
    expect(screen.getByTestId('status-device')).toHaveTextContent('Connected');
    // The extension is shown once, on its own line.
    expect(screen.getByText('sp_ABCDEFGHIJKLMNOP')).toBeInTheDocument();
  });

  it('keeps Call disabled, with the reason, until the device registers', async () => {
    transport = fakeTransport(call, { autoRegister: false });
    await startDevice();
    renderDialer();
    act(() => transport.fireLink('connected'));
    fireEvent.change(destinationField(), { target: { value: '2125550199' } });
    expect(callButton()).toBeDisabled();
    expect(screen.getByTestId('call-blockers')).toHaveTextContent(/not registered/);
    expect(screen.getByTestId('status-registration')).toHaveTextContent('Registering');

    act(() => transport.fireLink('registered'));
    expect(callButton()).toBeEnabled();
  });

  it('explains a missing softphone service and does not ask for call history', async () => {
    vi.mocked(softphoneApi.bootstrap).mockRejectedValue(
      new ApiError(404, 'Cannot GET /api/softphone/bootstrap', {
        message: 'Cannot GET /api/softphone/bootstrap',
      }),
    );
    await startDevice();
    renderDialer();
    expect(screen.getByRole('alert')).toHaveTextContent(/not available on the server yet/);
    // An operator is not shown the route or the status code.
    expect(screen.queryByText(/Technical detail/)).not.toBeInTheDocument();
    expect(screen.getByText(/Call history appears here once/)).toBeInTheDocument();
    expect(softphoneApi.calls).not.toHaveBeenCalled();
    fireEvent.change(destinationField(), { target: { value: '2125550199' } });
    expect(callButton()).toBeDisabled();
  });

  it('gives owners the technical detail of a failure', async () => {
    useAuthStore.setState({
      user: { ...useAuthStore.getState().user!, role: 'OWNER' },
    });
    vi.mocked(softphoneApi.bootstrap).mockRejectedValue(new ApiError(404, 'Cannot GET /x'));
    await startDevice();
    renderDialer();
    expect(screen.getByText('Technical detail')).toBeInTheDocument();
  });

  it('shows a blocked microphone and keeps Call disabled', async () => {
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: async () => {
          const error = new Error('denied');
          error.name = 'NotAllowedError';
          throw error;
        },
      },
    });
    await startDevice();
    renderDialer();
    expect(screen.getByTestId('status-microphone')).toHaveTextContent('Blocked');
    expect(screen.getByRole('alert')).toHaveTextContent(/Microphone access is blocked/);
    fireEvent.change(destinationField(), { target: { value: '2125550199' } });
    expect(callButton()).toBeDisabled();
  });
});

describe('placing and handling a call', () => {
  async function placeCall() {
    await startDevice();
    renderDialer();
    fireEvent.change(destinationField(), { target: { value: '2125550199' } });
    await act(async () => {
      fireEvent.click(callButton());
    });
  }

  it('authorizes, then calls, and shows Ringing and Connected only on SIP events', async () => {
    await placeCall();
    expect(softphoneApi.prepareOutbound).toHaveBeenCalledWith(
      expect.objectContaining({ destinationNumber: '2125550199' }),
    );
    expect(transport.invited).toHaveLength(1);
    expect(screen.getByTestId('call-state')).toHaveTextContent('Calling');
    expect(screen.queryByTestId('call-timer')).not.toBeInTheDocument();

    act(() => call.fire({ type: 'progress' }));
    expect(screen.getByTestId('call-state')).toHaveTextContent('Ringing');
    expect(screen.queryByTestId('call-timer')).not.toBeInTheDocument();

    act(() => call.fire({ type: 'confirmed' }));
    expect(screen.getByTestId('call-state')).toHaveTextContent('Connected');
    expect(screen.getByTestId('call-timer')).toBeInTheDocument();
    expect(screen.getByTestId('status-call')).toHaveTextContent('Connected');
  });

  it('places one call for a double click', async () => {
    await startDevice();
    renderDialer();
    fireEvent.change(destinationField(), { target: { value: '2125550199' } });
    await act(async () => {
      fireEvent.click(callButton());
      fireEvent.click(callButton());
    });
    expect(softphoneApi.prepareOutbound).toHaveBeenCalledTimes(1);
    expect(transport.invited).toHaveLength(1);
  });

  it('mutes, holds, sends tones from the keypad and hangs up', async () => {
    await placeCall();
    act(() => call.fire({ type: 'confirmed' }));

    const mute = screen.getByRole('button', { name: 'Mute' });
    fireEvent.click(mute);
    expect(screen.getByRole('button', { name: 'Unmute' })).toHaveAttribute('aria-pressed', 'true');

    fireEvent.click(screen.getByRole('button', { name: 'Send tone 5' }));
    fireEvent.keyDown(window, { key: '#' });
    expect(call.calls).toEqual(expect.arrayContaining(['mute', 'dtmf:5', 'dtmf:#']));
    expect(screen.getByText('Tones sent: 5#')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Hold' }));
    expect(screen.getByTestId('call-state')).toHaveTextContent('On hold');
    expect(screen.getByRole('button', { name: 'Send tone 5' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Resume' }));

    fireEvent.click(screen.getByRole('button', { name: 'Hang up' }));
    expect(call.calls).toContain('terminate');
    act(() => call.fire({ type: 'ended', cause: 'Terminated' }));
    expect(screen.getByTestId('call-state')).toHaveTextContent('Ended');
  });

  it('shows a busy line and a declined call in plain words', async () => {
    await placeCall();
    act(() => call.fire({ type: 'failed', cause: 'Busy', statusCode: 486 }));
    expect(screen.getByTestId('call-state')).toHaveTextContent('Busy');
    expect(screen.getByTestId('call-panel')).toHaveTextContent('The line is busy.');
    // A new call can be placed straight away.
    expect(callButton()).toBeEnabled();
  });

  it('shows the server’s refusal when the call is not authorized', async () => {
    vi.mocked(softphoneApi.prepareOutbound).mockRejectedValue(
      new ApiError(422, 'refused', { message: 'Calling is limited to US and Canada numbers.' }),
    );
    await placeCall();
    expect(screen.getByTestId('call-state')).toHaveTextContent('Failed');
    expect(screen.getByTestId('call-panel')).toHaveTextContent(
      'Calling is limited to US and Canada numbers.',
    );
    expect(transport.invited).toHaveLength(0);
  });

  it('offers a tap when the browser blocks the call audio', async () => {
    HTMLMediaElement.prototype.play = vi.fn(async () =>
      Promise.reject(new Error('NotAllowedError')),
    );
    await placeCall();
    await act(async () => {
      call.fire({ type: 'remote-stream', stream: { id: 'r' } as unknown as MediaStream });
      await Promise.resolve();
    });
    act(() => call.fire({ type: 'confirmed' }));
    const tap = await screen.findByRole('button', { name: 'Tap to hear the call' });
    HTMLMediaElement.prototype.play = vi.fn(async () => undefined);
    await act(async () => {
      fireEvent.click(tap);
    });
    await waitFor(() => expect(getState().call.remoteAudio).toBe('playing'));
  });
});

describe('recent calls', () => {
  it('shows a loading state, then the calls with outcome, time and duration', async () => {
    let resolve: (value: { items: SoftphoneCallDto[]; nextCursor: string | null }) => void = () =>
      undefined;
    vi.mocked(softphoneApi.calls).mockReturnValue(
      new Promise((done) => {
        resolve = done;
      }),
    );
    await startDevice();
    renderDialer();
    expect(screen.getByLabelText('Loading recent calls')).toBeInTheDocument();
    await act(async () => {
      resolve({
        items: [
          callRecord(),
          callRecord({
            id: 'c2',
            status: 'BUSY',
            durationSeconds: null,
            answeredAt: null,
            outcomeNotice: 'The line was busy.',
          }),
        ],
        nextCursor: null,
      });
    });
    const list = screen.getByRole('region', { name: 'Recent calls' });
    expect(await within(list).findAllByText('+1 (310) 555-0142')).toHaveLength(2);
    expect(within(list).getByText('2:05')).toBeInTheDocument();
    expect(within(list).getByText(/The line was busy/)).toBeInTheDocument();
    expect(within(list).getAllByText(/Outgoing/)).toHaveLength(2);
  });

  it('fills the dial field from Call back, and does not dial', async () => {
    vi.mocked(softphoneApi.calls).mockResolvedValue({ items: [callRecord()], nextCursor: null });
    await startDevice();
    renderDialer();
    const back = await screen.findByRole('button', { name: /Call back/ });
    fireEvent.click(back);
    expect(destinationField().value).toBe('+13105550142');
    expect(screen.getByText(/Nothing is dialled until you do/)).toBeInTheDocument();
    expect(softphoneApi.prepareOutbound).not.toHaveBeenCalled();
    expect(transport.invited).toHaveLength(0);
  });

  it('shows an empty line, and an error with a retry', async () => {
    await startDevice();
    renderDialer();
    expect(await screen.findByText('No calls on this line yet.')).toBeInTheDocument();
  });

  it('shows an error with a retry when the history cannot load', async () => {
    vi.mocked(softphoneApi.calls).mockRejectedValue(new ApiError(500, 'boom'));
    await startDevice();
    renderDialer();
    const region = screen.getByRole('region', { name: 'Recent calls' });
    expect(await within(region).findByText(/server had a problem/)).toBeInTheDocument();
    vi.mocked(softphoneApi.calls).mockResolvedValue({ items: [callRecord()], nextCursor: null });
    fireEvent.click(within(region).getByRole('button', { name: 'Try again' }));
    expect(await within(region).findByRole('button', { name: /Call back/ })).toBeInTheDocument();
  });

  it('pages through older calls', async () => {
    vi.mocked(softphoneApi.calls)
      .mockResolvedValueOnce({ items: [callRecord()], nextCursor: 'cursor-2' })
      .mockResolvedValueOnce({
        items: [callRecord({ id: 'c9', destinationE164: '+14165550100', toE164: '+14165550100' })],
        nextCursor: null,
      });
    await startDevice();
    renderDialer();
    fireEvent.click(await screen.findByRole('button', { name: 'Show older calls' }));
    expect(await screen.findByText('+1 (416) 555-0100')).toBeInTheDocument();
    expect(softphoneApi.calls).toHaveBeenLastCalledWith({ limit: 10, cursor: 'cursor-2' });
    expect(screen.queryByRole('button', { name: 'Show older calls' })).not.toBeInTheDocument();
  });

  it('refreshes when the API pushes a call update', async () => {
    await startDevice();
    renderDialer();
    await screen.findByText('No calls on this line yet.');
    vi.mocked(softphoneApi.calls).mockResolvedValue({ items: [callRecord()], nextCursor: null });
    await act(async () => {
      for (const handler of socketHandlers.get('softphone.call.updated') ?? []) handler({});
    });
    expect(await screen.findByRole('button', { name: /Call back/ })).toBeInTheDocument();
  });
});

describe('contacts', () => {
  it('lets a voice-app account fill the field from a contact', async () => {
    useAuthStore.setState({ user: { ...useAuthStore.getState().user!, experience: 'voice' } });
    vi.mocked(softphoneApi.contacts).mockResolvedValue([
      {
        id: 'k1',
        name: 'Dojo Owner',
        company: 'Gracie Barra',
        email: null,
        notes: null,
        starred: false,
        source: 'manual',
        phones: [{ e164: '+12125550199', label: 'mobile' }],
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ]);
    await startDevice();
    renderDialer();
    fireEvent.change(await screen.findByLabelText('Search contacts'), {
      target: { value: 'dojo' },
    });
    fireEvent.click(await screen.findByRole('button', { name: /Use Dojo Owner/ }));
    expect(destinationField().value).toBe('+12125550199');
    expect(softphoneApi.prepareOutbound).not.toHaveBeenCalled();
  });

  it('does not ask a console account for contacts it may not read', async () => {
    await startDevice();
    renderDialer();
    expect(screen.queryByLabelText('Search contacts')).not.toBeInTheDocument();
    expect(softphoneApi.contacts).not.toHaveBeenCalled();
  });
});

describe('leaving the portal', () => {
  function renderPortal() {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    return render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={['/softphone/dial']}>
          <Routes>
            <Route path="/softphone/*" element={<SoftphoneApp />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );
  }

  it('starts one device for the shell and the page together, and releases it on unmount', async () => {
    const factory = vi.fn(() => transport);
    await act(async () => {
      void initSoftphone({ transportFactory: factory });
    });
    const view = renderPortal();
    await act(async () => {
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    });
    expect(factory).toHaveBeenCalledTimes(1);
    expect(softphoneApi.bootstrap).toHaveBeenCalledTimes(1);

    view.unmount();
    expect(transport.stopped).toBe(1);
    expect(getState().deviceStarted).toBe(false);
  });
});
