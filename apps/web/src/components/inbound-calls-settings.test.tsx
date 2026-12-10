import type { PhoneNumberDto } from '@pstn-twilio/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { api } from '../lib/api-client';

import { InboundCallsSettings } from './inbound-calls-settings';

vi.mock('../lib/api-client', () => ({
  api: { numbers: { list: vi.fn(), update: vi.fn() } },
}));

function number(overrides: Partial<PhoneNumberDto> = {}): PhoneNumberDto {
  return {
    id: 'pn877',
    phoneNumberE164: '+18776524532',
    twilioIncomingPhoneNumberSid: 'PN877',
    friendlyName: '(877) 652-4532',
    country: 'US',
    region: null,
    locality: null,
    postalCode: null,
    areaCode: '877',
    numberType: 'TOLL_FREE',
    capabilities: { voice: true, sms: true, mms: false },
    whatsappCompatibilityStatus: 'NOT_GUARANTEED',
    voiceWebhookUrl: 'https://example.test/webhooks/twilio/voice/inbound',
    smsWebhookUrl: 'https://example.test/webhooks/twilio/messaging/inbound',
    statusCallbackUrl: 'https://example.test/webhooks/twilio/voice/status',
    inboundCallsEnabled: false,
    active: true,
    purchasedAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...overrides,
  };
}

function renderSettings() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <InboundCallsSettings />
    </QueryClientProvider>,
  );
}

describe('InboundCallsSettings', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('lists each number with a switch that is off for a number taking no calls', async () => {
    vi.mocked(api.numbers.list).mockResolvedValue([number()]);
    renderSettings();

    const toggle = await screen.findByRole('switch', {
      name: 'Accept incoming calls on +1 (877) 652-4532',
    });
    expect(toggle).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByText(/Callers hear a busy signal/)).toBeInTheDocument();
  });

  it('switches incoming calls on for the number and saves it', async () => {
    vi.mocked(api.numbers.list).mockResolvedValue([number()]);
    vi.mocked(api.numbers.update).mockResolvedValue(number({ inboundCallsEnabled: true }));
    renderSettings();

    const toggle = await screen.findByRole('switch', { name: /877/ });
    fireEvent.click(toggle);

    await waitFor(() =>
      expect(api.numbers.update).toHaveBeenCalledWith('pn877', { inboundCallsEnabled: true }),
    );
    await waitFor(() => expect(toggle).toHaveAttribute('aria-checked', 'true'));
    expect(screen.getByText(/Rings your browser/)).toBeInTheDocument();
  });

  it('switches a ringing number off', async () => {
    vi.mocked(api.numbers.list).mockResolvedValue([number({ inboundCallsEnabled: true })]);
    vi.mocked(api.numbers.update).mockResolvedValue(number({ inboundCallsEnabled: false }));
    renderSettings();

    fireEvent.click(await screen.findByRole('switch', { name: /877/ }));

    await waitFor(() =>
      expect(api.numbers.update).toHaveBeenCalledWith('pn877', { inboundCallsEnabled: false }),
    );
    await waitFor(() =>
      expect(screen.getByRole('switch', { name: /877/ })).toHaveAttribute('aria-checked', 'false'),
    );
  });

  it('puts the switch back and explains why when the API refuses', async () => {
    vi.mocked(api.numbers.list).mockResolvedValue([number({ inboundCallsEnabled: true })]);
    vi.mocked(api.numbers.update).mockRejectedValue(new Error('Twilio is down'));
    renderSettings();

    const toggle = await screen.findByRole('switch', { name: /877/ });
    fireEvent.click(toggle);

    expect(await screen.findByRole('alert')).toHaveTextContent(
      "Couldn't change incoming calls for +1 (877) 652-4532: Twilio is down",
    );
    await waitFor(() => expect(toggle).toHaveAttribute('aria-checked', 'true'));
  });

  it('gives every number its own switch', async () => {
    vi.mocked(api.numbers.list).mockResolvedValue([
      number(),
      number({
        id: 'pn667',
        phoneNumberE164: '+16672206726',
        twilioIncomingPhoneNumberSid: 'PN667',
        friendlyName: '(667) 220-6726',
        inboundCallsEnabled: true,
      }),
    ]);
    renderSettings();

    const switches = await screen.findAllByRole('switch');
    expect(switches).toHaveLength(2);
    expect(switches[0]).toHaveAttribute('aria-checked', 'false');
    expect(switches[1]).toHaveAttribute('aria-checked', 'true');
  });

  it('disables the switch for a deactivated number', async () => {
    vi.mocked(api.numbers.list).mockResolvedValue([number({ active: false })]);
    renderSettings();

    const toggle = await screen.findByRole('switch', { name: /877/ });
    expect(toggle).toBeDisabled();
    expect(screen.getByText(/Turned off\. Reactivate the number first\./)).toBeInTheDocument();
  });

  it('says so when there are no Twilio numbers', async () => {
    vi.mocked(api.numbers.list).mockResolvedValue([]);
    renderSettings();

    expect(await screen.findByText(/No Twilio numbers yet/)).toBeInTheDocument();
  });
});
