import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render as renderBase, screen, waitFor } from '@testing-library/react';
import type { ReactElement } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { readCalls } from '../lib/call-log';
import { writeMagentaLine } from '../lib/magenta-line';

import { MagentaDialPage } from './dial';

/**
 * The /magenta Dial page is the shared Dial page — sheet dialer with its big Next,
 * Sheet target pickers, post-call status panel — with one difference: Call opens a
 * tel: link, so the call leaves through the Magenta eSIM in the iPhone.
 */

const MAGENTA = '+436764641354';
/** The first sheet load is slower than the 1 s default under jsdom. */
const TIMEOUT = { timeout: 6000 };
/** Hoisted: a vi.mock factory is lifted above every top-level binding. */
const ROWS = vi.hoisted(() => [
  { row: 2, name: 'BJJ Wien', phone: '0664 1234567', status: '' },
  { row: 3, name: 'Judo Graz', phone: '0662 123456', status: 'Voicemail' },
  { row: 4, name: 'No number', phone: '—', status: '' },
]);

const push = vi.hoisted(() =>
  vi.fn(async (body: { sheetTitle: string; orderedTags: string[]; destinationE164: string }) => ({
    spreadsheetId: 'ss1',
    sheetTitle: body.sheetTitle,
    rowIndex: 2,
    duplicateRows: [],
    cellValue: body.orderedTags.join(', '),
    personalisation: [],
    personalisationNote: null,
    timeZone: 'Europe/Vienna',
    timeZoneSource: 'address' as const,
    emailStatus: 'NONE' as const,
    emailTo: null,
    emailTemplate: null,
    emailDueAt: null,
    emailNote: 'No follow-up email for this status.',
  })),
);

// The cost panel has its own tests; it reads costs from the carrier-portal API.
vi.mock('../../components/live-cost-panel', () => ({ LiveCostPanel: () => null }));
vi.mock('../../lib/api-client', () => {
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
  return {
    ApiError: MockApiError,
    api: {
      sheets: {
        status: vi.fn().mockResolvedValue({
          connected: false,
          email: null,
          configured: true,
          missing: [],
          // /magenta works the job portal's own Google account, so that is the
          // connection the picker offers.
          portals: [
            {
              portal: 'default',
              label: 'Martial Arts',
              purpose: '',
              expectedEmail: 'owner@example.at',
              email: null,
              connected: false,
              configured: true,
              missing: [],
              projectId: null,
            },
            {
              portal: 'magenta',
              label: 'Job Portal',
              purpose: '',
              expectedEmail: 'owner@example.at',
              email: 'owner@example.at',
              connected: true,
              configured: true,
              missing: [],
              projectId: null,
            },
          ],
        }),
        listSpreadsheets: vi.fn().mockResolvedValue([{ spreadsheetId: 'ss1', name: 'Austria' }]),
        listTabs: vi.fn().mockResolvedValue([{ sheetId: 1, title: 'Wien' }]),
        dialList: vi.fn().mockResolvedValue({ sheetTitle: 'Wien', phoneColumn: 'C', rows: ROWS }),
        push,
      },
      // The workspace wires these up even on a line that cannot use them.
      voicemailDrop: { get: vi.fn().mockResolvedValue(null), drop: vi.fn() },
      recordings: { startTwilioBackup: vi.fn() },
    },
  };
});

// The Dial page's other panels are no part of this flow, and each one polls the API.
vi.mock('../../components/ai-agent-panel', () => ({ AiAgentPanel: () => null }));
vi.mock('../../components/email-finder-status', () => ({ EmailFinderStatus: () => null }));
vi.mock('../../components/deepen-switch', () => ({ DeepenSwitch: () => null }));
vi.mock('../../components/phone-hunter-switch', () => ({ PhoneHunterSwitch: () => null }));
vi.mock('../../components/whatsapp-panel', () => ({ WhatsAppPanel: () => null }));
vi.mock('../../components/social-enrichment-button', () => ({
  SocialEnrichmentButton: () => null,
}));
vi.mock('../../components/personalize-button', () => ({ PersonalizeButton: () => null }));
vi.mock('../../components/meta-ad-filter-button', () => ({ MetaAdFilterButton: () => null }));
vi.mock('../../components/fb-groups-button', () => ({ FbGroupsButton: () => null }));

function render(ui: ReactElement) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return renderBase(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/magenta/dial']}>{ui}</MemoryRouter>
    </QueryClientProvider>,
  );
}

/** The tel: links the page handed to the phone app, in order. */
let clickSpy: ReturnType<typeof vi.spyOn> | null = null;
function watchTelLinks(): string[] {
  const hrefs: string[] = [];
  clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    const href = this.getAttribute('href') ?? '';
    if (href.startsWith('tel:')) hrefs.push(href);
  });
  return hrefs;
}

describe('the Magenta eSIM Dial page', () => {
  let telLinks: string[];

  beforeEach(() => {
    window.localStorage.clear();
    writeMagentaLine(MAGENTA);
    window.localStorage.setItem('pstn-twilio.sheets.magenta.spreadsheetId', 'ss1');
    window.localStorage.setItem('pstn-twilio.sheets.magenta.spreadsheetName', 'Austria');
    window.localStorage.setItem('pstn-twilio.sheets.magenta.sheetTitle', 'Wien');
    push.mockClear();
    telLinks = watchTelLinks();
  });

  afterEach(() => {
    // Only the anchor spy: restoring every mock would also reset the module-level
    // api mocks, and the next test would find no sheet.
    clickSpy?.mockRestore();
    clickSpy = null;
  });

  it('is the Twilio Dial page: same sections, same sheet dialer, same big Next', async () => {
    render(<MagentaDialPage />);

    expect(screen.getByRole('heading', { name: 'Dial · Magenta eSIM' })).toBeTruthy();
    for (const section of ['Line readiness', 'Outbound performance', 'Sheet target']) {
      expect(screen.getByRole('heading', { name: section })).toBeTruthy();
    }
    // The sheet dialer is the one with the big Next button, on the selected tab.
    expect(await screen.findByRole('heading', { name: /Sheet dialer · Wien/ })).toBeTruthy();
    expect(await screen.findByRole('button', { name: 'Start' }, TIMEOUT)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Start from row…' })).toBeTruthy();
    const next = await screen.findByRole('button', { name: /^Next: / }, TIMEOUT);
    expect(next.textContent).toContain('Next');
    expect(next.textContent).toContain('BJJ Wien');

    // The Sheet target selection, the same one the other Dial pages use.
    expect(await screen.findByLabelText('Spreadsheet')).toBeTruthy();
    expect(await screen.findByLabelText('Sheet tab')).toBeTruthy();

    for (const name of ['Paste', 'Recall', 'Call', 'Clear']) {
      expect(screen.getByRole('button', { name })).toBeTruthy();
    }
    // Mute and Hangup would be lies on a line whose audio is in the iPhone.
    expect(screen.queryByRole('button', { name: 'Mute' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Hangup' })).toBeNull();
    // And Twilio-only controls stay off.
    expect((screen.getByRole('button', { name: 'No R2' }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect(
      (screen.getByRole('button', { name: 'Drop voicemail' }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it('dials an Austrian number in the phone app, then asks how the call went', async () => {
    render(<MagentaDialPage />);

    const field = screen.getByLabelText('Destination (E.164)');
    expect(field.getAttribute('placeholder')).toBe('0664 1234567');
    fireEvent.change(field, { target: { value: '0664 9998877' } });

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Call' }));
    });

    // One tel: link, in E.164, and the page says who is handling the call.
    await waitFor(() => expect(telLinks).toEqual(['tel:+436649998877']));
    expect(await screen.findByText(/Call in progress on your Magenta eSIM/)).toBeTruthy();
    expect(screen.getByText(/sound, mute and hang-up are in the Phone app/)).toBeTruthy();

    // Coming back is what ends the call on this page.
    fireEvent.click(screen.getByRole('button', { name: 'Call finished' }));

    expect(await screen.findByText(/How did the call to/)).toBeTruthy();
    expect(
      screen.getByRole('heading', { name: /How did the call to 436649998877 go/ }),
    ).toBeTruthy();

    const [logged] = readCalls();
    expect(logged).toMatchObject({ destinationE164: '+436649998877', callerE164: MAGENTA });
    expect(logged?.endedAt).not.toBeNull();
  });

  it('writes the Sheet row from the same statuses the post-call panel offers', async () => {
    render(<MagentaDialPage />);
    fireEvent.change(screen.getByLabelText('Destination (E.164)'), {
      target: { value: '+436649998877' },
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Call' }));
    });
    await waitFor(() => expect(telLinks).toHaveLength(1));
    fireEvent.click(await screen.findByRole('button', { name: 'Call finished' }));

    await screen.findByText(/How did the call to/);
    fireEvent.click(screen.getByRole('button', { name: 'Voicemail' }));

    await waitFor(() =>
      expect(push).toHaveBeenCalledWith(
        expect.objectContaining({
          spreadsheetId: 'ss1',
          sheetTitle: 'Wien',
          orderedTags: ['Voicemail'],
          destinationE164: '+436649998877',
          callerE164: MAGENTA,
        }),
      ),
    );
    // The status the sheet got is the status the local history shows.
    await waitFor(() => expect(readCalls()[0]?.status).toBe('NO_ANSWER'));
  });

  it('calls the next sheet row from the big Next button, through a tel: link', async () => {
    render(<MagentaDialPage />);

    // The tab's numbers load into the sheet dialer; Next is its big button.
    await screen.findByRole('button', { name: 'Start' }, TIMEOUT);
    const next = screen.getByRole('button', { name: /^Next: / });
    await act(async () => {
      fireEvent.click(next);
    });

    await waitFor(() => expect(telLinks).toEqual(['tel:+436641234567']));
    expect(await screen.findByText(/Call in progress on your Magenta eSIM/)).toBeTruthy();
    // The row that was called is remembered for the tab.
    expect(window.localStorage.getItem('pstn-twilio.sheet-dialer.position:ss1:Wien')).toBe('2');
  });

  it('drops the call and its record when the user says they never called', async () => {
    render(<MagentaDialPage />);
    fireEvent.change(screen.getByLabelText('Destination (E.164)'), {
      target: { value: '+436649998877' },
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Call' }));
    });
    await screen.findByText(/Call in progress on your Magenta eSIM/);

    fireEvent.click(screen.getByRole('button', { name: /didn't call/ }));

    await waitFor(() =>
      expect(screen.queryByText(/Call in progress on your Magenta eSIM/)).toBeNull(),
    );
    expect(readCalls()).toEqual([]);
  });

  it('keeps Call off until the Magenta number is set', async () => {
    writeMagentaLine(null);
    render(<MagentaDialPage />);

    fireEvent.change(screen.getByLabelText('Destination (E.164)'), {
      target: { value: '+436649998877' },
    });
    expect((screen.getByRole('button', { name: 'Call' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/Set your Magenta number in Settings before dialling/)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Set your Magenta number' })).toBeTruthy();
  });

  it('refuses a premium-rate number, which the flat rate does not cover', async () => {
    render(<MagentaDialPage />);
    fireEvent.change(screen.getByLabelText('Destination (E.164)'), {
      target: { value: '0900 123456' },
    });
    expect(
      await screen.findByText(/Austrian premium-rate numbers .* are billed separately/),
    ).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Call' }) as HTMLButtonElement).disabled).toBe(true);
    expect(telLinks).toEqual([]);
  });
});
