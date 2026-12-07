import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it } from 'vitest';

import { CallControls } from '../components/call-controls';
import { EmergencyNotice } from '../components/emergency-notice';

function renderControls(overrides: Partial<Parameters<typeof CallControls>[0]> = {}) {
  const props = {
    state: 'answered' as const,
    direction: 'OUTBOUND' as const,
    remoteNumber: '+12125550199',
    answeredAt: Date.now() - 65_000,
    isMuted: false,
    isHeld: false,
    notice: null,
    onAnswer: () => undefined,
    onDecline: () => undefined,
    onHangup: () => undefined,
    onToggleMute: () => undefined,
    onToggleHold: () => undefined,
    onDtmf: () => undefined,
    ...overrides,
  };
  return render(
    <MemoryRouter>
      <CallControls {...props} />
    </MemoryRouter>,
  );
}

describe('CallControls', () => {
  it('renders nothing when there is no call', () => {
    const { container } = renderControls({ state: 'none', direction: null, answeredAt: null });
    expect(container).toBeEmptyDOMElement();
  });

  it('offers Answer and Decline for a ringing inbound call, and no timer', () => {
    renderControls({ state: 'ringing', direction: 'INBOUND', answeredAt: null });
    expect(screen.getByRole('button', { name: 'Answer' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Decline' })).toBeInTheDocument();
    expect(screen.queryByTestId('call-timer')).not.toBeInTheDocument();
    // The keypad must not be offered before the call is connected.
    expect(screen.queryByRole('button', { name: 'Send 1' })).not.toBeInTheDocument();
  });

  it('does not show a running timer while the call is only ringing', () => {
    renderControls({ state: 'ringing', direction: 'OUTBOUND', answeredAt: null });
    expect(screen.queryByTestId('call-timer')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeInTheDocument();
  });

  it('shows the timer and full controls once answered', () => {
    renderControls();
    expect(screen.getByTestId('call-timer')).toHaveTextContent('1:05');
    expect(screen.getByRole('button', { name: 'Hang up' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Mute' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Hold' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Send 5' })).toBeInTheDocument();
  });

  it('shows Resume when the call is held', () => {
    renderControls({ state: 'held', isHeld: true });
    expect(screen.getByRole('button', { name: 'Resume' })).toBeInTheDocument();
  });

  it('shows Unmute when muted', () => {
    renderControls({ isMuted: true });
    expect(screen.getByRole('button', { name: 'Unmute' })).toBeInTheDocument();
  });

  it('replaces the controls with a notice on a failed call', () => {
    renderControls({
      state: 'failed',
      answeredAt: null,
      notice: 'No common audio codec with the carrier.',
    });
    expect(screen.getByText(/no common audio codec/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Hang up' })).not.toBeInTheDocument();
  });

  it('never presents emergency calling as available', () => {
    render(<EmergencyNotice text="Emergency calling is not available on this line." />);
    expect(screen.getByRole('note')).toBeInTheDocument();
    expect(screen.getAllByText(/Emergency calling is not available/i).length).toBeGreaterThan(0);
    expect(screen.getByText(/no compliant emergency route/i)).toBeInTheDocument();
  });
});
