import type { EmailFinderStatusDto, SheetsMorePhoneNumbersDto } from '@pstn-twilio/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { api } from '../lib/api-client';

import { PhoneHunterSwitch } from './phone-hunter-switch';

vi.mock('../lib/api-client', () => ({
  api: {
    phoneHunter: { start: vi.fn(), status: vi.fn(), setRunning: vi.fn() },
    sheets: { morePhoneNumbers: vi.fn() },
  },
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
  jobId: 'job-p',
  status: 'RUNNING',
  total: 40,
  done: 10,
  found: 6,
  phones: {
    rowsDone: 6,
    numbersAdded: 9,
    withoutNewNumbers: 4,
    full: 3,
    nothingToSearch: 2,
    cellLimit: 10,
    waitingBehind: 0,
  },
};
const prepared: SheetsMorePhoneNumbersDto = {
  spreadsheetId: 'ss1',
  spreadsheetName: 'U.S. Conquest',
  created: 50,
  tabs: [{ sheetTitle: 'Texas', column: 'AA', created: true, skipped: null }],
};

function renderSwitch() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <PhoneHunterSwitch spreadsheetId="ss1" sheetTitle="Texas" />
    </QueryClientProvider>,
  );
}

describe('PhoneHunterSwitch', () => {
  beforeEach(() => {
    vi.mocked(api.phoneHunter.start).mockReset();
    vi.mocked(api.phoneHunter.status).mockReset();
    vi.mocked(api.phoneHunter.setRunning).mockReset();
    vi.mocked(api.sheets.morePhoneNumbers).mockReset();
  });

  it('is off for a tab that never ran it, and turning it on starts the hunt', async () => {
    vi.mocked(api.phoneHunter.status).mockResolvedValue(base);
    vi.mocked(api.phoneHunter.start).mockResolvedValue(running);
    renderSwitch();
    const toggle = await screen.findByRole('switch', { name: 'Phone Hunter:' });
    await waitFor(() => expect(toggle).toBeEnabled());
    expect(toggle).toHaveAttribute('aria-checked', 'false');
    // Picking the tab queues nothing by itself.
    expect(api.phoneHunter.start).not.toHaveBeenCalled();
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle).toHaveAttribute('aria-checked', 'true'));
    expect(api.phoneHunter.start).toHaveBeenCalledWith('ss1', 'Texas');
    expect(
      await screen.findByText(/10 of 40 rows hunted · 9 new numbers on 6 rows/),
    ).toBeInTheDocument();
    expect(screen.getByText(/3 rows already hold 10 numbers/)).toBeInTheDocument();
  });

  it('turning it off pauses the job', async () => {
    vi.mocked(api.phoneHunter.status).mockResolvedValue(running);
    vi.mocked(api.phoneHunter.start).mockResolvedValue(running);
    vi.mocked(api.phoneHunter.setRunning).mockResolvedValue({ ...running, status: 'PAUSED' });
    renderSwitch();
    const toggle = await screen.findByRole('switch', { name: 'Phone Hunter:' });
    await waitFor(() => expect(toggle).toHaveAttribute('aria-checked', 'true'));
    // On when the tab was picked: rows that gained a number since are queued.
    await waitFor(() => expect(api.phoneHunter.start).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(toggle).toBeEnabled());
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle).toHaveAttribute('aria-checked', 'false'));
    expect(api.phoneHunter.setRunning).toHaveBeenCalledWith('job-p', 'pause');
    expect(api.phoneHunter.start).toHaveBeenCalledTimes(1);
  });

  it('says when it waits behind the address hunt', async () => {
    const behind = {
      ...running,
      phones: { ...running.phones!, waitingBehind: 120 },
    };
    vi.mocked(api.phoneHunter.status).mockResolvedValue(behind);
    vi.mocked(api.phoneHunter.start).mockResolvedValue(behind);
    renderSwitch();
    expect(
      await screen.findByText('Queued behind 120 rows of the address hunt: those go first.'),
    ).toBeInTheDocument();
  });

  it('adds the column to every U.S. Conquest sheet', async () => {
    vi.mocked(api.phoneHunter.status).mockResolvedValue(base);
    vi.mocked(api.sheets.morePhoneNumbers).mockResolvedValue(prepared);
    renderSwitch();
    fireEvent.click(
      await screen.findByRole('button', { name: /Add to every U\.S\. Conquest sheet/ }),
    );
    await waitFor(() => expect(api.sheets.morePhoneNumbers).toHaveBeenCalledTimes(1));
    expect(await screen.findByRole('button', { name: 'Added to 50 sheets' })).toBeInTheDocument();
  });

  it('shows the error when the server cannot be reached', async () => {
    vi.mocked(api.phoneHunter.status).mockRejectedValue(
      new Error('Cannot GET /api/email-finder/phones/status'),
    );
    renderSwitch();
    expect(await screen.findByText(/Phone Hunter: Cannot GET/)).toBeInTheDocument();
    expect(screen.getByRole('switch', { name: 'Phone Hunter:' })).toBeDisabled();
  });
});
