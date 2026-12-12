import { JOB_CATALOG, isPhoneJob, type JobDto, type JobsDto } from '@pstn-twilio/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { JobsPage } from './jobs';

const mocks = vi.hoisted(() => ({
  list: vi.fn(),
  place: vi.fn(),
  phone: vi.fn(),
  resetQuotas: vi.fn(),
}));

vi.mock('../lib/api-client', () => {
  class ApiError extends Error {
    constructor(
      readonly status: number,
      message: string,
    ) {
      super(message);
    }
  }
  return {
    ApiError,
    api: {
      jobs: {
        list: mocks.list,
        place: mocks.place,
        phone: mocks.phone,
        resetQuotas: mocks.resetQuotas,
      },
    },
  };
});

const NOW = Date.now();
const iso = (msAgo: number) => new Date(NOW - msAgo).toISOString();

function jobsDto(
  overrides: Partial<Record<string, Partial<JobDto>>> = {},
  quotaReset: JobsDto['quotaReset'] = { requestedAt: null, applied: [] },
): JobsDto {
  return {
    jobs: JOB_CATALOG.map((entry) => ({
      ...entry,
      runOn: 'pc' as const,
      placedAt: null,
      lease: { host: null, until: null, prev: null },
      hosts: [],
      phoneOn: !isPhoneJob(entry.id),
      ...overrides[entry.id],
    })),
    server: { memAvailableMb: 4300, memTotalMb: 7740, at: iso(20_000) },
    quotaReset,
  };
}

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <JobsPage />
    </QueryClientProvider>,
  );
}

function card(name: string): HTMLElement {
  return screen.getByRole('heading', { name }).closest('li')!;
}

describe('Jobs dashboard', () => {
  beforeEach(() => {
    mocks.list.mockReset();
    mocks.place.mockReset();
  });

  it('lists every PC job, with a server switch only where the job can move', async () => {
    mocks.list.mockResolvedValue(
      jobsDto({
        'maps-refresh': {
          lease: { host: 'pc', until: new Date(NOW + 60_000).toISOString(), prev: null },
          hosts: [
            { host: 'pc', state: 'running', detail: 'Texas, 120 of 254 searches', at: iso(30_000) },
          ],
        },
      }),
    );
    renderPage();
    await screen.findByRole('heading', { name: 'Maps refresh' });

    for (const job of JOB_CATALOG) {
      const row = card(job.name);
      const toggle = within(row).queryByRole('switch');
      if (job.serverCapable) {
        expect(toggle?.getAttribute('aria-checked')).toBe('false');
      } else if (isPhoneJob(job.id)) {
        // The A20e jobs get their own switch instead of "PC only".
        expect(toggle?.getAttribute('aria-checked')).toBe('false');
        expect(within(row).queryByText('PC only')).toBeNull();
      } else {
        expect(toggle).toBeNull();
        expect(within(row).getByText('PC only')).toBeTruthy();
      }
    }
    const maps = card('Maps refresh');
    expect(within(maps).getByText('Running on the PC.')).toBeTruthy();
    expect(within(maps).getByText('Texas, 120 of 254 searches')).toBeTruthy();
    expect(screen.getByText(/Server memory free: 4\.2 GB of 7\.6 GB/)).toBeTruthy();
  });

  it('resets every daily quota with one switch, and flips the A20e switch', async () => {
    mocks.list.mockResolvedValue(jobsDto());
    mocks.resetQuotas.mockResolvedValue(
      jobsDto({}, { requestedAt: iso(0), applied: [{ host: 'pc', at: iso(0) }] }),
    );
    mocks.phone.mockResolvedValue(jobsDto({ 'phone-google': { phoneOn: true } }));
    renderPage();

    await screen.findByRole('heading', { name: 'Maps refresh' });
    fireEvent.click(screen.getByRole('button', { name: 'Reset all daily quotas' }));
    await waitFor(() => expect(mocks.resetQuotas).toHaveBeenCalledTimes(1));
    expect(await screen.findByText(/applied by the PC/)).toBeTruthy();

    const google = card('Google searches (A20e)');
    const switchOn = within(google).getByRole('switch');
    expect(switchOn.getAttribute('aria-checked')).toBe('false');
    fireEvent.click(switchOn);
    await waitFor(() => expect(mocks.phone).toHaveBeenCalledWith('phone-google', true));
  });

  it('moves a job to the server only when its switch is turned on', async () => {
    mocks.list.mockResolvedValue(jobsDto());
    mocks.place.mockResolvedValue(
      jobsDto({
        'opening-hours': {
          runOn: 'server',
          lease: { host: 'pc', until: new Date(NOW + 60_000).toISOString(), prev: null },
        },
      }),
    );
    renderPage();
    await screen.findByRole('heading', { name: 'Opening hours' });
    expect(mocks.place).not.toHaveBeenCalled();

    fireEvent.click(within(card('Opening hours')).getByRole('switch'));
    await waitFor(() => expect(mocks.place).toHaveBeenCalledWith('opening-hours', 'server'));
    const row = card('Opening hours');
    await waitFor(() =>
      expect(within(row).getByRole('switch').getAttribute('aria-checked')).toBe('true'),
    );
    expect(
      within(row).getByText(/Moving to the server: waiting for the PC to stop it/),
    ).toBeTruthy();
  });

  it('brings a job back to the PC when the switch is turned off', async () => {
    mocks.list.mockResolvedValue(jobsDto({ 'meta-ads': { runOn: 'server' } }));
    mocks.place.mockResolvedValue(jobsDto());
    renderPage();
    await screen.findByRole('heading', { name: 'Meta ads' });
    fireEvent.click(within(card('Meta ads')).getByRole('switch'));
    await waitFor(() => expect(mocks.place).toHaveBeenCalledWith('meta-ads', 'pc'));
  });

  it('shows a runner that stopped reporting', async () => {
    mocks.list.mockResolvedValue(
      jobsDto({
        'email-finder': {
          hosts: [{ host: 'pc', state: 'running', detail: null, at: iso(20 * 60_000) }],
        },
      }),
    );
    renderPage();
    await screen.findByRole('heading', { name: 'Email finder' });
    expect(within(card('Email finder')).getByText('Not reporting')).toBeTruthy();
  });

  it('tells a non-owner the page is the owner’s', async () => {
    const { ApiError } = (await import('../lib/api-client')) as unknown as {
      ApiError: new (status: number, message: string) => Error;
    };
    mocks.list.mockRejectedValue(new ApiError(403, 'Forbidden'));
    renderPage();
    expect(await screen.findByText('Only the owner can see and move the jobs.')).toBeTruthy();
  });
});
