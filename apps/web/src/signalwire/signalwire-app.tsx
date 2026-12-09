import { useEffect } from 'react';
import { NavLink, Navigate, Route, Routes, useLocation } from 'react-router-dom';

import { MathHousePage } from '../components/math-house';
import { useAuthStore } from '../lib/auth-store';

import { SwCallBar } from './components/sw-call-bar';
import { SwLinkStatus } from './components/sw-link-status';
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

/**
 * The SignalWire portal, mounted at `/signalwire/*`.
 *
 * A third, independent area: outside the console's AppLayout, outside `/voice` and
 * outside `/softphone`. It talks only to the SignalWire API and the SignalWire call
 * server. Every page header names the provider, so nobody mistakes which line a button
 * dials on.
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

  return (
    <div className="min-h-screen bg-slate-50">
      <header className="border-b border-slate-200 bg-white">
        <div className="mx-auto flex max-w-5xl flex-wrap items-center gap-4 px-4 py-3">
          <div>
            <p className="text-sm font-semibold text-slate-900">Softphone</p>
            <p className="text-xs font-semibold uppercase tracking-wide text-sky-700">SignalWire</p>
          </div>
          <nav className="flex flex-wrap gap-1 text-sm" aria-label="SignalWire sections">
            <NavItem to="/signalwire/dial">Dial</NavItem>
            <NavItem to="/signalwire/calls">Calls</NavItem>
            <NavItem to="/signalwire/contacts">Contacts</NavItem>
            <NavItem to="/signalwire/recordings">Recordings</NavItem>
            <NavItem to="/signalwire/voicemail">Voicemail</NavItem>
            <NavItem to="/signalwire/settings">Settings</NavItem>
            <NavItem to="/signalwire/diagnostics">Diagnostics</NavItem>
            <NavItem to="/signalwire/math-house">Math House</NavItem>
            {role === 'OWNER' && <NavItem to="/signalwire/owner">Owner</NavItem>}
          </nav>
          <div className="ml-auto flex items-center gap-2">
            <SwLinkStatus phase={phase} link={link} />
            <a
              href="/dashboard"
              className="rounded-md border border-slate-300 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
            >
              Console
            </a>
          </div>
        </div>
      </header>

      <div className="mx-auto max-w-5xl space-y-3 px-4 pt-4">
        {phase === 'unavailable' && (
          <div
            role="alert"
            className="flex flex-wrap items-center gap-3 rounded-xl border border-rose-200 bg-rose-50 p-4 text-sm text-rose-900"
          >
            <span>{error ?? 'The SignalWire API is unavailable.'}</span>
            <span className="ml-auto">
              <SwButton onClick={() => void initSwPhone()}>Retry</SwButton>
            </span>
          </div>
        )}
        {phase === 'blocked' && (
          <div className="rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900">
            The SignalWire call server is not available yet, so this browser cannot register or
            place calls. See Diagnostics for what is missing.
          </div>
        )}
        {(link === 'registration-failed' || link === 'disconnected') &&
          phase === 'ready' &&
          !live && (
            <div className="flex items-center gap-3 rounded-xl border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">
              Lost the connection to the SignalWire call server.
              <span className="ml-auto">
                <SwButton onClick={() => void swPhone.reconnect()}>Reconnect</SwButton>
              </span>
            </div>
          )}
        {/* The Dial page has its own call controls (SignalWire takes no incoming calls). */}
        {!onDialPage && <SwCallBar />}
      </div>

      <main className="mx-auto max-w-5xl px-4 py-6">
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
          <Route path="*" element={<Navigate to="dial" replace />} />
        </Routes>
      </main>
      <p className="sr-only" aria-live="polite">
        Realtime {realtime}
      </p>
    </div>
  );
}

function NavItem({ to, children }: { to: string; children: React.ReactNode }) {
  return (
    <NavLink
      to={to}
      className={({ isActive }) =>
        `rounded-md px-3 py-1.5 font-medium ${isActive ? 'bg-sky-800 text-white' : 'text-slate-700 hover:bg-slate-100'}`
      }
    >
      {children}
    </NavLink>
  );
}
