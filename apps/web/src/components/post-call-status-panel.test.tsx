/**
 * The post-call panel publishes as soon as a status is chosen — there is no
 * button to press — and shows what the push wrote, including the three
 * personalised sentences built from the school's own pages and the note when
 * there are fewer than three.
 */
import type { SheetsStatusDto } from '@pstn-twilio/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { api } from '../lib/api-client';

import { PostCallStatusPanel } from './post-call-status-panel';

vi.mock('../lib/api-client', () => ({
  api: { sheets: { push: vi.fn() } },
}));

const pushed: SheetsStatusDto = {
  spreadsheetId: 'sheet-1',
  sheetTitle: 'Texas',
  rowIndex: 42,
  duplicateRows: [],
  cellValue:
    'Voicemail, I rang on Tuesday, right around your kids karate class, from: 6672206726, time: 9:29pm on a Friday',
  personalisation: [
    'I rang on Tuesday, right around your kids karate class, so this note is shorter than the voicemail.',
    'You have taught karate since 1998; the calls that arrive mid-class are the ones that book.',
  ],
  personalisationNote: 'Only 2 of 3 sentences had facts behind them for this school.',
  timeZone: 'America/Chicago',
  timeZoneSource: 'zip',
  emailStatus: 'CANCELLED',
  emailTo: null,
  emailTemplate: null,
  emailDueAt: null,
  emailNote: 'Booked a demo — no follow-up email.',
};

function renderPanel(callEndedAt: string | null = '2026-10-23T14:29:00.000Z') {
  const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <PostCallStatusPanel
        callId="call-1"
        destinationE164="+16672206726"
        callerE164="+12025550123"
        callEndedAt={callEndedAt}
        spreadsheetId="sheet-1"
        sheetTitle="Texas"
        onDismiss={() => undefined}
      />
    </QueryClientProvider>,
  );
}

describe('post-call status panel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    vi.mocked(api.sheets.push).mockResolvedValue(pushed);
  });

  it('publishes a status the moment it is chosen', async () => {
    renderPanel();
    fireEvent.click(screen.getByRole('button', { name: 'Voicemail' }));

    // No publish button: choosing the status is the publish.
    expect(screen.queryByRole('button', { name: /^Push/ })).not.toBeInTheDocument();
    await waitFor(() => expect(api.sheets.push).toHaveBeenCalledTimes(1));
    expect(api.sheets.push).toHaveBeenCalledWith(
      expect.objectContaining({ orderedTags: ['Voicemail'], sheetTitle: 'Texas' }),
    );
    expect(await screen.findByText(/Written to row 42/)).toBeInTheDocument();
  });

  it('overwrites the cell when another status is chosen', async () => {
    renderPanel();
    fireEvent.click(screen.getByRole('button', { name: 'Voicemail' }));
    await waitFor(() => expect(api.sheets.push).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('button', { name: 'Not interested' }));

    await waitFor(() =>
      expect(api.sheets.push).toHaveBeenLastCalledWith(
        expect.objectContaining({ orderedTags: ['Voicemail', 'Not interested'] }),
      ),
    );
  });

  it('holds statuses while the call is still up', async () => {
    renderPanel(null);
    fireEvent.click(screen.getByRole('button', { name: 'Voicemail' }));

    expect(api.sheets.push).not.toHaveBeenCalled();
    expect(screen.getByText(/Written as soon as the call ends/)).toBeInTheDocument();
  });

  it('shows the personalised sentences and why there were not three', async () => {
    renderPanel();
    fireEvent.click(screen.getByRole('button', { name: 'Voicemail' }));
    await waitFor(() => expect(api.sheets.push).toHaveBeenCalled());
    expect(await screen.findByText('Personalised from their site:')).toBeInTheDocument();
    // Once in the cell text, once in the list of sentences.
    expect(
      screen.getAllByText(/I rang on Tuesday, right around your kids karate class/).length,
    ).toBeGreaterThanOrEqual(2);
    expect(screen.getByText(/Only 2 of 3 sentences/)).toBeInTheDocument();
  });

  it('says a row has no profile yet instead of leaving the cell bare', async () => {
    vi.mocked(api.sheets.push).mockResolvedValue({
      ...pushed,
      personalisation: [],
      personalisationNote:
        'No profile for this row yet. Run Personalize for this tab, then push again.',
    });
    renderPanel();
    fireEvent.click(screen.getByRole('button', { name: 'Voicemail' }));
    expect(await screen.findByText(/Run Personalize for this tab/)).toBeInTheDocument();
    expect(screen.queryByText('Personalised from their site:')).not.toBeInTheDocument();
  });

  it('offers a retry instead of a dead end when the push fails', async () => {
    vi.mocked(api.sheets.push).mockRejectedValueOnce(new Error('Google API error (write status)'));
    renderPanel();
    fireEvent.click(screen.getByRole('button', { name: 'Voicemail' }));

    expect(await screen.findByText(/Google API error \(write status\)/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(api.sheets.push).toHaveBeenCalledTimes(2));
    expect(await screen.findByText(/Written to row 42/)).toBeInTheDocument();
  });
});
