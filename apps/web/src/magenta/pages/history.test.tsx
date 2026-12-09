import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it } from 'vitest';

import { appendCall } from '../lib/call-log';

import { MagentaHistoryPage } from './history';

function call(over: Record<string, unknown> = {}) {
  return {
    id: 'c1',
    destinationE164: '+436641234567',
    callerE164: '+436764641354',
    dialedAt: '2026-12-09T10:00:00.000Z',
    endedAt: '2026-12-09T10:02:00.000Z',
    estimatedSeconds: 120,
    status: 'COMPLETED' as const,
    statusSource: 'estimate' as const,
    statuses: [],
    ...over,
  };
}

function renderPage() {
  return render(
    <MemoryRouter initialEntries={['/magenta/history']}>
      <MagentaHistoryPage />
    </MemoryRouter>,
  );
}

describe('the Magenta history page', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it('says what to do when nothing has been called', () => {
    renderPage();
    expect(screen.getByText(/No calls yet/)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Dial page' }).getAttribute('href')).toBe(
      '/magenta/dial',
    );
  });

  it('lists the calls with the estimate, the status and a way back to the number', () => {
    appendCall(call());
    appendCall(
      call({
        id: 'c2',
        destinationE164: '+43662123456',
        dialedAt: '2026-12-09T09:00:00.000Z',
        endedAt: '2026-12-09T09:00:04.000Z',
        estimatedSeconds: 4,
        status: 'NO_ANSWER',
      }),
    );
    appendCall(
      call({
        id: 'c3',
        destinationE164: '+43662999888',
        dialedAt: '2026-12-09T08:00:00.000Z',
        estimatedSeconds: 60,
        status: 'BUSY',
        statusSource: 'statuses',
        statuses: ['Line is busy'],
      }),
    );

    renderPage();

    expect(screen.getByText('+43 664 1234567')).toBeTruthy();
    expect(screen.getByText(/2:00 \(estimated\)/)).toBeTruthy();
    expect(screen.getByText('Answered')).toBeTruthy();
    expect(screen.getByText('No answer')).toBeTruthy();
    expect(screen.getByText('Busy')).toBeTruthy();
    // A status the user chose is not called an estimate.
    expect(screen.getByText(/· Line is busy/)).toBeTruthy();
    expect(screen.getAllByRole('link', { name: 'Dial again' })[0]?.getAttribute('href')).toBe(
      '/magenta/dial?to=%2B436641234567',
    );
    expect(screen.getByText('3 calls · 1 answered')).toBeTruthy();
  });
});
