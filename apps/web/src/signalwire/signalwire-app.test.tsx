import type { UserDto } from '@pstn-twilio/shared';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { useAuthStore } from '../lib/auth-store';

import { useSwLineStore } from './lib/sw-line';
import { SignalwireApp } from './signalwire-app';

/** The SignalWire portal wears the Twilio console's frame. */

const sw = vi.hoisted(() => ({ state: {} as Record<string, unknown> }));

vi.mock('./hooks/use-sw-phone', () => {
  const useSwPhone = (select: (s: Record<string, unknown>) => unknown) => select(sw.state);
  useSwPhone.getState = () => sw.state;
  return {
    useSwPhone,
    initSwPhone: vi.fn(async () => undefined),
    releaseSwPhone: vi.fn(),
    swPhone: { reconnect: vi.fn() },
    isSwCallLive: (state: string) => !['none', 'ended', 'failed'].includes(state),
  };
});
vi.mock('./hooks/use-sw-realtime', () => ({ useSwRealtime: () => 'connected' }));
vi.mock('./components/sw-call-bar', () => ({ SwCallBar: () => null }));
vi.mock('./pages/sw-sheet-dial', () => ({ SwSheetDialPage: () => <p>dial page</p> }));
vi.mock('./pages/sw-calls', () => ({ SwCallsPage: () => <p>calls page</p> }));
vi.mock('./pages/sw-contacts', () => ({ SwContactsPage: () => null }));
vi.mock('./pages/sw-recordings', () => ({ SwRecordingsPage: () => null }));
vi.mock('./pages/sw-voicemail', () => ({ SwVoicemailPage: () => null }));
vi.mock('./pages/sw-settings', () => ({ SwSettingsPage: () => null }));
vi.mock('./pages/sw-diagnostics', () => ({ SwDiagnosticsPage: () => null }));
vi.mock('./pages/sw-admin', () => ({ SwAdminPage: () => <p>owner page</p> }));
vi.mock('../components/math-house', () => ({ MathHousePage: () => null }));

function makeState(overrides: Record<string, unknown> = {}) {
  return {
    phase: 'ready',
    link: 'registered',
    error: null,
    bootstrap: {
      callerIds: [
        { id: 'cid1', e164: '+15093004000', label: 'Main', active: true, gatewayConfigured: true },
        { id: 'cid2', e164: '+15093004001', label: null, active: true, gatewayConfigured: true },
        { id: 'off', e164: '+15093004002', label: 'Off', active: false, gatewayConfigured: true },
      ],
      settings: { defaultCallerIdId: 'cid1' },
      readiness: { canCallPstn: true },
    },
    call: { state: 'none' },
    ...overrides,
  };
}

function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/signalwire/*" element={<SignalwireApp />} />
      </Routes>
    </MemoryRouter>,
  );
}

describe('SignalWire portal frame', () => {
  beforeEach(() => {
    window.localStorage.clear();
    useSwLineStore.setState({ lineId: null });
    sw.state = makeState();
    useAuthStore.setState({
      user: { id: 'u1', email: 'owner@example.com', role: 'OWNER' } as UserDto,
    });
  });

  it('has the Twilio console header, pills and sidebar', () => {
    renderAt('/signalwire/dial');
    expect(screen.getByText('pstn-twilio')).toBeTruthy();
    expect(screen.getByText('owner@example.com')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Sign out' })).toBeTruthy();
    expect(screen.getByTitle('API: ok')).toBeTruthy();
    expect(screen.getByTitle('Realtime: ok')).toBeTruthy();
    expect(screen.getByTitle('Phone: Registered')).toBeTruthy();

    const nav = screen.getByRole('navigation');
    const labels = within(nav)
      .getAllByRole('link')
      .map((a) => a.textContent);
    expect(labels).toEqual([
      'Dial',
      'Calls',
      'Contacts',
      'Recordings',
      'Voicemail',
      'Math House',
      'Settings',
      'Diagnostics',
      'Owner',
      'Twilio console',
    ]);
    // The Twilio console's active-link style.
    expect(within(nav).getByRole('link', { name: 'Dial' }).className).toContain('bg-slate-900');
    expect(within(nav).getByRole('link', { name: 'Calls' }).className).not.toContain(
      'bg-slate-900',
    );
    expect(screen.getByText('dial page')).toBeTruthy();
  });

  it('picks the active number in the header, from the active caller IDs only', () => {
    renderAt('/signalwire/calls');
    // One switcher in the header, one in the (hidden on desktop) mobile menu.
    const select = screen.getAllByRole('combobox')[0] as HTMLSelectElement;
    expect(select.value).toBe('cid1');
    expect(Array.from(select.options).map((o) => o.textContent)).toEqual([
      // formatPhone() writes U.S. numbers with their country code: the operator
      // runs an Austrian line and dials these, so +1 is the honest label.
      '+1 (509) 300-4000 · Main',
      '+1 (509) 300-4001',
    ]);
    fireEvent.change(select, { target: { value: 'cid2' } });
    expect(useSwLineStore.getState().lineId).toBe('cid2');
    expect(window.localStorage.getItem('pstn-signalwire.line')).toBe('cid2');
  });

  it('locks the active number while a call runs', () => {
    sw.state = makeState({ call: { state: 'active' } });
    renderAt('/signalwire/dial');
    expect((screen.getAllByRole('combobox')[0] as HTMLSelectElement).disabled).toBe(true);
  });

  it('hides the Owner page from admins', () => {
    useAuthStore.setState({
      user: { id: 'u2', email: 'admin@example.com', role: 'ADMIN' } as UserDto,
    });
    renderAt('/signalwire/owner');
    expect(screen.queryByRole('link', { name: 'Owner' })).toBeNull();
    expect(screen.queryByText('owner page')).toBeNull();
  });

  it('shows a lost API in the pills and offers a retry', () => {
    sw.state = makeState({ phase: 'unavailable', error: 'SignalWire API down', link: 'idle' });
    renderAt('/signalwire/dial');
    expect(screen.getByTitle('API: down')).toBeTruthy();
    expect(screen.getByTitle('Phone: SignalWire API unreachable')).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toContain('SignalWire API down');
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
  });
});
