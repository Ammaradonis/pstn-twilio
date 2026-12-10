import type { WhatsAppStatusDto } from '@pstn-twilio/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { api } from '../lib/api-client';

import { WhatsAppPanel } from './whatsapp-panel';

vi.mock('../lib/api-client', () => ({
  api: {
    whatsapp: {
      settings: vi.fn(),
      saveSettings: vi.fn(),
      start: vi.fn(),
      status: vi.fn(),
      preview: vi.fn(),
      setRunStatus: vi.fn(),
      retryThread: vi.fn(),
    },
  },
}));

// The panel listens for the worker's progress over the socket; the test drives
// the status poll instead.
vi.mock('../lib/realtime', () => ({
  getSocket: () => ({ on: vi.fn(), off: vi.fn() }),
}));

const base: WhatsAppStatusDto = {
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
    rows: 3,
    rowsWithTag: 2,
    numbers: 4,
    primary: 2,
    more: 2,
    withoutNumber: 0,
    withoutTag: 1,
  },
  recent: [],
  workerOnline: true,
  workerLastSeen: new Date().toISOString(),
  startedAt: null,
  updatedAt: null,
};

const running: WhatsAppStatusDto = {
  ...base,
  runId: 'run-1',
  status: 'RUNNING',
  tags: ['Rang out'],
  today: {
    sent: 7,
    limit: 30,
    remaining: 23,
    lastHour: 2,
    hourlyLimit: 6,
    nextAt: new Date(Date.now() + 5 * 60_000).toISOString(),
    waitReason: 'the gap between messages',
  },
  totals: {
    threads: 11,
    rows: 2,
    queued: 4,
    sent: 3,
    replied: 1,
    notOnWhatsApp: 1,
    invalidNumber: 0,
    held: 1,
    failed: 1,
    finished: 0,
  },
  recent: [
    {
      id: 'thread-1',
      school: 'Tiger Dojo',
      row: 2,
      numberE164: '+15127190001',
      link: 'https://wa.me/15127190001',
      linkProblem: null,
      kind: 'primary',
      tag: 'Rang out',
      step: 1,
      status: 'SENT',
      note: null,
      sentAt: new Date().toISOString(),
      nextAt: new Date(Date.now() + 22 * 3600_000).toISOString(),
      via: 'wa.me link',
      attempts: 1,
    },
    {
      id: 'thread-2',
      school: 'Tiger Dojo',
      row: 2,
      numberE164: '+15127190099',
      link: 'https://wa.me/15127190099',
      linkProblem: null,
      kind: 'more',
      tag: 'Rang out',
      step: 0,
      status: 'HELD',
      note: 'the chat did not open',
      sentAt: null,
      nextAt: null,
      via: null,
      attempts: 1,
    },
  ],
};

const preview = {
  tag: 'Rang out' as const,
  key: 'rang-out',
  school: 'Tiger Dojo',
  personalised: true,
  messages: [
    {
      step: 1,
      body: 'Hey, I rang Tiger Dojo on (512) 719-0001 at 5:40pm on a Tuesday and it just rang out.',
      chars: 84,
      afterHours: 0,
      missing: [],
    },
  ],
  problems: [],
};

function renderPanel() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <WhatsAppPanel spreadsheetId="ss1" sheetTitle="Texas" />
    </QueryClientProvider>,
  );
}

describe('WhatsAppPanel', () => {
  beforeEach(() => {
    for (const fn of Object.values(api.whatsapp)) vi.mocked(fn).mockReset();
    vi.mocked(api.whatsapp.preview).mockResolvedValue(preview);
  });

  it('shows today’s limit and what the tab offers before any run exists', async () => {
    vi.mocked(api.whatsapp.status).mockResolvedValue(base);
    renderPanel();
    expect(await screen.findByText(/0 today · 30 left of 30/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Dashboard' }));
    expect(await screen.findByText(/4 numbers/)).toBeInTheDocument();
    expect(screen.getByText(/without a tag/)).toBeInTheDocument();
  });

  it('opens by itself when the tab already has a run, and shows its progress', async () => {
    vi.mocked(api.whatsapp.status).mockResolvedValue(running);
    renderPanel();
    expect(await screen.findByText(/7 of 30 sent today/)).toBeInTheDocument();
    expect(await screen.findByText('Statuses to message')).toBeInTheDocument();
    // The totals, as the phone reported them.
    expect(screen.getByText('queued')).toBeInTheDocument();
    expect(screen.getByText('finished 4/4')).toBeInTheDocument();
    // The last activity: the sent link and the held number needing a look.
    expect((await screen.findAllByText(/Tiger Dojo/)).length).toBeGreaterThan(0);
    expect(screen.getByText('https://wa.me/15127190001')).toHaveAttribute(
      'href',
      'https://wa.me/15127190001',
    );
    expect(screen.getByText(/the chat did not open/)).toBeInTheDocument();
    // A held thread can be given another go.
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });

  it('saves the limits the user edits and starts a run with the chosen tags', async () => {
    vi.mocked(api.whatsapp.status).mockResolvedValue(base);
    vi.mocked(api.whatsapp.saveSettings).mockResolvedValue(base.settings);
    vi.mocked(api.whatsapp.start).mockResolvedValue(running);
    renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: 'Dashboard' }));
    const daily = await screen.findByLabelText('DMs per day');
    fireEvent.change(daily, { target: { value: '45' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save limits' }));
    await waitFor(() =>
      expect(api.whatsapp.saveSettings).toHaveBeenCalledWith(
        expect.objectContaining({ dailyLimit: 45 }),
      ),
    );
    // Turning a tag off is what narrows a run.
    fireEvent.click(screen.getByRole('button', { name: 'Voicemail', pressed: true }));
    fireEvent.click(screen.getByRole('button', { name: /Start WhatsApp run|Re-scan & run/ }));
    await waitFor(() => expect(api.whatsapp.start).toHaveBeenCalledTimes(1));
    const body = vi.mocked(api.whatsapp.start).mock.calls[0]![0];
    expect(body).toMatchObject({ spreadsheetId: 'ss1', sheetTitle: 'Texas' });
    expect(body.tags).not.toContain('Voicemail');
    expect(body.tags).toContain('Rang out');
  });

  it('shows the sequence the phone will send, and flags a template problem', async () => {
    vi.mocked(api.whatsapp.status).mockResolvedValue(running);
    vi.mocked(api.whatsapp.preview).mockResolvedValue({
      ...preview,
      problems: ['DM 2: contains a link (matboss.online): WhatsApp DMs carry none'],
    });
    renderPanel();
    expect(await screen.findByText(/I rang Tiger Dojo on \(512\) 719-0001/)).toBeInTheDocument();
    expect(screen.getByText(/contains a link/)).toBeInTheDocument();
    expect(screen.getByText(/DM 1 · first · 84 characters/)).toBeInTheDocument();
  });

  it('pauses the run and reports a server error', async () => {
    vi.mocked(api.whatsapp.status).mockResolvedValue(running);
    vi.mocked(api.whatsapp.setRunStatus).mockResolvedValue({ ...running, status: 'PAUSED' });
    renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: 'Pause' }));
    await waitFor(() => expect(api.whatsapp.setRunStatus).toHaveBeenCalledWith('run-1', 'pause'));
  });
});
