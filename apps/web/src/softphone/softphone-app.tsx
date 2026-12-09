import { useEffect } from 'react';
import { NavLink, Navigate, Route, Routes, useLocation } from 'react-router-dom';

import { MathHousePage } from '../components/math-house';

import { CallControls } from './components/call-controls';
import { releaseSoftphone, useSoftphoneDevice } from './hooks/use-softphone-device';
import { isCallInProgress } from './lib/dial-readiness';
import { BulkvsDialPage } from './pages/bulkvs-dial';
import { CallsPage } from './pages/calls';
import { DevicesPage } from './pages/devices';
import { DiagnosticsPage } from './pages/diagnostics';
import { RecordingsPage } from './pages/recordings';

/**
 * The softphone portal.
 *
 * Mounted at `/softphone/*`, separately from the console's `AppLayout` and from
 * `/voice/*`. The header says "FreeSWITCH + BulkVS" on every page, because a user who
 * has both consoles open needs to know which provider they are looking at before they
 * press a button.
 *
 * The active-call surface is mounted at the *shell* level, not on the dialer page, so
 * navigating between tabs never hides a live call's controls.
 */
export function SoftphoneApp() {
  const device = useSoftphoneDevice();
  const location = useLocation();

  // One SIP stack per tab: `init` is idempotent, and leaving the portal releases
  // the device (after the call, if one is in progress), so the console never
  // keeps a registration that nothing on screen could answer.
  useEffect(() => {
    void device.init();
    return () => releaseSoftphone();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per mount
  }, []);

  // Closing or reloading the tab ends the call; ask first.
  const callLive = isCallInProgress(device.call.state);
  useEffect(() => {
    if (!callLive) return undefined;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [callLive]);

  // The Dial page has its own call controls for the calls it places; an incoming call
  // still needs this bar there, for Answer and Decline.
  const onDialPage = /\/softphone\/dial\/?$/.test(location.pathname);
  const showsCall =
    device.call.state !== 'none' && (!onDialPage || device.call.direction === 'INBOUND');

  return (
    <div className="min-h-screen bg-slate-50">
      <header className="border-b border-slate-200 bg-white">
        <div className="mx-auto flex max-w-5xl flex-wrap items-center gap-4 px-4 py-3">
          <div>
            <p className="text-sm font-semibold text-slate-900">Softphone</p>
            <p className="text-xs text-slate-500">FreeSWITCH + BulkVS</p>
          </div>
          <nav className="flex flex-wrap gap-1 text-sm" aria-label="Softphone sections">
            <NavItem to="/softphone/dial">Dial</NavItem>
            <NavItem to="/softphone/calls">Calls</NavItem>
            <NavItem to="/softphone/recordings">Recordings</NavItem>
            <NavItem to="/softphone/devices">Device</NavItem>
            <NavItem to="/softphone/diagnostics">Diagnostics</NavItem>
            <NavItem to="/softphone/math-house">Math House</NavItem>
          </nav>
          <a
            href="/dashboard"
            className="ml-auto rounded-md border border-slate-300 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
          >
            Console
          </a>
        </div>
      </header>

      {/* One persistent call surface: never inside a route, so switching tabs cannot
          hide the controls for a call that is still up. */}
      {showsCall && (
        <div className="mx-auto max-w-5xl px-4 pt-4">
          <CallControls
            state={device.call.state}
            direction={device.call.direction}
            remoteNumber={device.call.remoteNumber}
            answeredAt={device.call.answeredAt}
            isMuted={device.call.isMuted}
            isHeld={device.call.isHeld}
            notice={device.call.notice}
            onAnswer={device.answer}
            onDecline={device.decline}
            onHangup={device.hangup}
            onToggleMute={device.toggleMute}
            onToggleHold={device.toggleHold}
            onDtmf={device.sendDtmf}
          />
        </div>
      )}

      <main className="mx-auto max-w-5xl px-4 py-6">
        <Routes>
          <Route index element={<Navigate to="dial" replace />} />
          <Route path="dial" element={<BulkvsDialPage />} />
          <Route path="calls" element={<CallsPage />} />
          <Route path="recordings" element={<RecordingsPage />} />
          <Route path="devices" element={<DevicesPage />} />
          <Route path="diagnostics" element={<DiagnosticsPage />} />
          <Route path="math-house" element={<MathHousePage softphone="bulkvs" />} />
          <Route path="*" element={<Navigate to="dial" replace />} />
        </Routes>
      </main>
    </div>
  );
}

function NavItem({ to, children }: { to: string; children: React.ReactNode }) {
  return (
    <NavLink
      to={to}
      className={({ isActive }) =>
        `rounded-md px-3 py-1.5 font-medium ${
          isActive ? 'bg-slate-900 text-white' : 'text-slate-700 hover:bg-slate-100'
        }`
      }
    >
      {children}
    </NavLink>
  );
}
