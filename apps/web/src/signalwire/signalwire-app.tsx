import { useEffect } from 'react';
import { Navigate, Route, Routes, useLocation } from 'react-router-dom';

import { ConsoleShell, type ShellNavItem } from '../components/console-shell';
import { MathHousePage } from '../components/math-house';
import { useAuthStore } from '../lib/auth-store';

import { SwCallBar } from './components/sw-call-bar';
import { SwLineSwitcher, SwStatusPills } from './components/sw-header';
import { SwButton } from './components/sw-ui';
import {
  initSwPhone,
  isSwCallLive,
  releaseSwPhone,
  swPhone,
  useSwPhone,
} from './hooks/use-sw-phone';
import { useSwRealtime } from './hooks/use-sw-realtime';
import { SwAdminPage } from './pages/sw-admin';
import { SwCallsPage } from './pages/sw-calls';
import { SwContactsPage } from './pages/sw-contacts';
import { SwDiagnosticsPage } from './pages/sw-diagnostics';
import { SwRecordingsPage } from './pages/sw-recordings';
import { SwSettingsPage } from './pages/sw-settings';
import { SwSheetDialPage } from './pages/sw-sheet-dial';
import { SwVoicemailPage } from './pages/sw-voicemail';

const PRIMARY_NAV: ShellNavItem[] = [
  { to: '/signalwire/dial', label: 'Dial' },
  { to: '/signalwire/calls', label: 'Calls' },
  { to: '/signalwire/contacts', label: 'Contacts' },
  { to: '/signalwire/recordings', label: 'Recordings' },
  { to: '/signalwire/voicemail', label: 'Voicemail' },
  { to: '/signalwire/math-house', label: 'Math House' },
];

/**
 * The SignalWire portal, mounted at `/signalwire/*`.
 *
 * It wears the Twilio console's frame (header, active-number picker, connection
 * pills, sidebar) so the two softphones look and work alike, but it is still its own
 * area: it talks only to the SignalWire API and the SignalWire call server, and every
 * page header names the provider, so nobody mistakes which line a button dials on.
 */
export function SignalwireApp() {
  const phase = useSwPhone((state) => state.phase);
  const link = useSwPhone((state) => state.link);
  const error = useSwPhone((state) => state.error);
  const callState = useSwPhone((state) => state.call.state);
  const role = useAuthStore((state) => state.user?.role);
  const location = useLocation();
  const onDialPage = /\/signalwire\/dial\/?$/.test(location.pathname);
  const realtime = useSwRealtime(phase === 'ready' || phase === 'blocked');

  useEffect(() => {
    void initSwPhone();
    return () => releaseSwPhone();
  }, []);

  const live = isSwCallLive(callState);
  useEffect(() => {
    if (!live) return undefined;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [live]);

  const secondaryNav: ShellNavItem[] = [
    { to: '/signalwire/settings', label: 'Settings' },
    { to: '/signalwire/diagnostics', label: 'Diagnostics' },
    ...(role === 'OWNER' ? [{ to: '/signalwire/owner', label: 'Owner' }] : []),
    { to: '/dashboard', label: 'Twilio console' },
  ];

  return (
    <ConsoleShell
      switcher={<SwLineSwitcher />}
      status={<SwStatusPills phase={phase} link={link} realtime={realtime} />}
      primaryNav={PRIMARY_NAV}
      secondaryNav={secondaryNav}
    >
      {/* Empty (and hidden) unless something needs saying. */}
      <div className="mb-4 space-y-3 empty:hidden">
        {phase === 'unavailable' && (
          <div
            role="alert"
            className="flex flex-wrap items-center gap-3 rounded border border-rose-200 bg-rose-50 p-3 text-sm text-rose-800"
          >
            <span>{error ?? 'The SignalWire API is unavailable.'}</span>
            <span className="ml-auto">
              <SwButton onClick={() => void initSwPhone()}>Retry</SwButton>
            </span>
          </div>
        )}
        {phase === 'blocked' && (
          <div className="rounded border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">
            The SignalWire call server is not available yet, so this browser cannot register or
            place calls. See Diagnostics for what is missing.
          </div>
        )}
        {(link === 'registration-failed' || link === 'disconnected') &&
          phase === 'ready' &&
          !live && (
            <div className="flex items-center gap-3 rounded border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">
              Lost the connection to the SignalWire call server.
              <span className="ml-auto">
                <SwButton onClick={() => void swPhone.reconnect()}>Reconnect</SwButton>
              </span>
            </div>
          )}
        {/* The Dial page has its own call controls (SignalWire takes no incoming calls). */}
        {!onDialPage && <SwCallBar />}
      </div>

      <Routes>
        <Route index element={<Navigate to="dial" replace />} />
        <Route path="dial" element={<SwSheetDialPage />} />
        <Route path="calls" element={<SwCallsPage />} />
        <Route path="contacts" element={<SwContactsPage />} />
        <Route path="recordings" element={<SwRecordingsPage />} />
        <Route path="voicemail" element={<SwVoicemailPage />} />
        <Route path="settings" element={<SwSettingsPage />} />
        <Route path="math-house" element={<MathHousePage softphone="signalwire" />} />
        <Route path="diagnostics" element={<SwDiagnosticsPage />} />
        {role === 'OWNER' && <Route path="owner" element={<SwAdminPage />} />}
        {/* Absolute, not relative: inside a splat route a relative `to="dial"`
            resolves against the path that did not match, so an admin opening
            /signalwire/owner (no Owner route for them) was sent to
            /signalwire/owner/dial, which matched here again, and so on — a
            redirect loop that froze the tab. */}
        <Route path="*" element={<Navigate to="/signalwire/dial" replace />} />
      </Routes>
      <p className="sr-only" aria-live="polite">
        Realtime {realtime}
      </p>
    </ConsoleShell>
  );
}
