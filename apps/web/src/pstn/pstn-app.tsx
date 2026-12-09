import type { PstnProvider } from '@pstn-twilio/shared';
import { useEffect } from 'react';
import { NavLink, Navigate, Route, Routes, useLocation, useNavigate } from 'react-router-dom';

import { MathHousePage } from '../components/math-house';

import { PstnCallBar, PstnLinkStatus } from './components/call-bar';
import { providerLabel } from './components/pstn-ui';
import { usePstnDevice } from './hooks/use-pstn-device';
import { PstnCallsPage, PstnMessagesPage, PstnSettingsPage } from './pages/console';
import { PstnNumberDetailPage, PstnNumbersPage } from './pages/numbers';
import { PstnDashboardPage, PstnDiagnosticsPage } from './pages/overview';
import { PstnSheetDialPage } from './pages/pstn-sheet-dial';

/**
 * The portal for one carrier.
 *
 * Mounted twice — `/voipms/*` and `/telnyx/*` — with the provider as the only
 * difference, so the two experiences cannot drift apart in layout or behaviour while
 * staying completely separate in data. Every request this shell makes is namespaced
 * by the provider, and the header names it on every page so a user with both open
 * cannot mistake one for the other.
 *
 * The active-call surface is mounted here, at the shell, not on the dialer page:
 * switching tabs must never hide the controls for a call that is still up.
 */

const ACCENT: Record<PstnProvider, string> = {
  VOIPMS: 'bg-indigo-800 text-white',
  TELNYX: 'bg-teal-800 text-white',
};

const SUBTITLE: Record<PstnProvider, string> = {
  VOIPMS: 'text-indigo-700',
  TELNYX: 'text-teal-700',
};

export function PstnProviderApp({ provider }: { provider: PstnProvider }) {
  const device = usePstnDevice(provider);
  const location = useLocation();
  const navigate = useNavigate();

  // One SIP stack per portal: `init` is idempotent, and the store is per provider, so
  // opening both portals yields two independent registrations.
  useEffect(() => {
    device.init();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per mount
  }, [provider]);

  // The dial page has its own call controls for the calls it places; an incoming call
  // still needs this bar there, for Answer and Decline.
  const onDialPage = /\/dial\/?$/.test(location.pathname);
  const showsCall =
    device.call.state !== 'none' && (!onDialPage || device.call.direction === 'INBOUND');

  return (
    <div className="min-h-screen bg-slate-50">
      <header className="border-b border-slate-200 bg-white">
        <div className="mx-auto flex max-w-5xl flex-wrap items-center gap-4 px-4 py-3">
          <div>
            <p className="text-sm font-semibold text-slate-900">Softphone</p>
            <p className={`text-xs font-semibold uppercase tracking-wide ${SUBTITLE[provider]}`}>
              {providerLabel(provider)}
            </p>
          </div>
          <nav
            className="flex flex-wrap gap-1 text-sm"
            aria-label={`${providerLabel(provider)} sections`}
          >
            <NavItem to="dashboard" accent={ACCENT[provider]}>
              Dashboard
            </NavItem>
            <NavItem to="numbers" accent={ACCENT[provider]}>
              Numbers
            </NavItem>
            <NavItem to="dial" accent={ACCENT[provider]}>
              Dial
            </NavItem>
            <NavItem to="calls" accent={ACCENT[provider]}>
              Calls
            </NavItem>
            <NavItem to="messages" accent={ACCENT[provider]}>
              Messages
            </NavItem>
            <NavItem to="settings" accent={ACCENT[provider]}>
              Settings
            </NavItem>
            <NavItem to="diagnostics" accent={ACCENT[provider]}>
              Diagnostics
            </NavItem>
            <NavItem to="math-house" accent={ACCENT[provider]}>
              Math House
            </NavItem>
          </nav>
          <div className="ml-auto flex items-center gap-2">
            <PstnLinkStatus state={device.linkState} detail={device.linkDetail} />
            <a
              href="/dashboard"
              className="rounded border border-slate-300 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
            >
              Console
            </a>
          </div>
        </div>
      </header>

      {device.error ? (
        <div className="mx-auto max-w-5xl px-4 pt-4">
          <p
            role="alert"
            className="rounded border border-rose-200 bg-rose-50 p-3 text-sm text-rose-800"
          >
            {device.error}
          </p>
        </div>
      ) : null}

      {showsCall && (
        <div className="mx-auto max-w-5xl px-4 pt-4">
          <PstnCallBar
            provider={provider}
            call={device.call}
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
          <Route index element={<Navigate to="dashboard" replace />} />
          <Route
            path="dashboard"
            element={
              <PstnDashboardPage
                provider={provider}
                onOpenNumber={(numberId) => navigate(`numbers/${numberId}`)}
              />
            }
          />
          <Route path="numbers" element={<PstnNumbersPage provider={provider} />} />
          <Route path="numbers/:numberId" element={<PstnNumberDetailPage provider={provider} />} />
          <Route
            path="numbers/:numberId/dial"
            element={<PstnSheetDialPage provider={provider} device={device} />}
          />
          <Route path="dial" element={<PstnSheetDialPage provider={provider} device={device} />} />
          <Route path="calls" element={<PstnCallsPage provider={provider} />} />
          <Route path="messages" element={<PstnMessagesPage provider={provider} />} />
          <Route path="settings" element={<PstnSettingsPage provider={provider} />} />
          <Route path="diagnostics" element={<PstnDiagnosticsPage provider={provider} />} />
          <Route
            path="math-house"
            element={<MathHousePage softphone={provider === 'VOIPMS' ? 'voipms' : 'telnyx'} />}
          />
          <Route path="*" element={<Navigate to="dashboard" replace />} />
        </Routes>
      </main>
    </div>
  );
}

function NavItem({
  to,
  accent,
  children,
}: {
  to: string;
  accent: string;
  children: React.ReactNode;
}) {
  return (
    <NavLink
      to={to}
      className={({ isActive }) =>
        `rounded px-3 py-1.5 font-medium ${isActive ? accent : 'text-slate-700 hover:bg-slate-100'}`
      }
    >
      {children}
    </NavLink>
  );
}
