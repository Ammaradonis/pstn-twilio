import type { EmailFinderStatusDto } from '@pstn-twilio/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { api } from '../lib/api-client';

import { DeepenSwitch } from './deepen-switch';

vi.mock('../lib/api-client', () => ({
  api: { deepen: { start: vi.fn(), status: vi.fn(), setRunning: vi.fn() } },
}));

const base: EmailFinderStatusDto = {
  jobId: null,
  status: null,
  total: 0,
  done: 0,
  found: 0,
  contactForms: 0,
  alreadyHadEmail: 0,
  workerOnline: true,
  workerLastSeen: null,
};
const running: EmailFinderStatusDto = {
  ...base,
  jobId: 'job-d',
  status: 'RUNNING',
  total: 40,
  done: 10,
  found: 3,
  deepen: { alreadyDeep: 7, noAddress: 2, addressesAdded: 4, waitingBehind: 0 },
};

function renderSwitch() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <DeepenSwitch spreadsheetId="ss1" sheetTitle="Texas" />
    </QueryClientProvider>,
  );
}

describe('DeepenSwitch', () => {
  beforeEach(() => {
    vi.mocked(api.deepen.start).mockReset();
    vi.mocked(api.deepen.status).mockReset();
    vi.mocked(api.deepen.setRunning).mockReset();
  });

  it('is off for a tab that never ran it, and turning it on starts the job', async () => {
    vi.mocked(api.deepen.status).mockResolvedValue(base);
    vi.mocked(api.deepen.start).mockResolvedValue(running);
    renderSwitch();
    const toggle = await screen.findByRole('switch', { name: 'Deepen:' });
    await waitFor(() => expect(toggle).toBeEnabled());
    expect(toggle).toHaveAttribute('aria-checked', 'false');
    // Nothing is queued just by picking the tab.
    expect(api.deepen.start).not.toHaveBeenCalled();
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle).toHaveAttribute('aria-checked', 'true'));
    expect(api.deepen.start).toHaveBeenCalledWith('ss1', 'Texas');
    expect(
      await screen.findByText(/10 of 40 rows re-researched · 4 new addresses on 3 rows/),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/7 rows were already researched for every address/),
    ).toBeInTheDocument();
  });

  it('turning it off pauses the job', async () => {
    vi.mocked(api.deepen.status).mockResolvedValue(running);
    vi.mocked(api.deepen.start).mockResolvedValue(running);
    vi.mocked(api.deepen.setRunning).mockResolvedValue({ ...running, status: 'PAUSED' });
    renderSwitch();
    const toggle = await screen.findByRole('switch', { name: 'Deepen:' });
    await waitFor(() => expect(toggle).toHaveAttribute('aria-checked', 'true'));
    // On when the tab was picked: rows that gained an address since are queued.
    await waitFor(() => expect(api.deepen.start).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(toggle).toBeEnabled());
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle).toHaveAttribute('aria-checked', 'false'));
    expect(api.deepen.setRunning).toHaveBeenCalledWith('job-d', 'pause');
    expect(api.deepen.start).toHaveBeenCalledTimes(1);
  });

  it('says when it waits behind rows that have no address yet', async () => {
    const behind = { ...running, deepen: { ...running.deepen!, waitingBehind: 120 } };
    vi.mocked(api.deepen.status).mockResolvedValue(behind);
    vi.mocked(api.deepen.start).mockResolvedValue(behind);
    renderSwitch();
    expect(
      await screen.findByText('Queued behind 120 rows with no address yet: those go first.'),
    ).toBeInTheDocument();
  });

  it('shows the error when the server cannot be reached', async () => {
    vi.mocked(api.deepen.status).mockRejectedValue(
      new Error('Cannot GET /api/email-finder/deepen/status'),
    );
    renderSwitch();
    expect(await screen.findByText(/Deepen: Cannot GET/)).toBeInTheDocument();
    expect(screen.getByRole('switch', { name: 'Deepen:' })).toBeDisabled();
  });
});
