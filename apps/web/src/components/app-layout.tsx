import { useState } from 'react';
import { NavLink, Outlet } from 'react-router-dom';

import { useAuthStore } from '../lib/auth-store';
import { useHomeScreenDesktopLayout } from '../lib/desktop-site';

import { ConnectionStatusBar } from './connection-status';
import { IncomingCallPopup } from './incoming-call-popup';
import { NumberSwitcher } from './number-switcher';
import { RecordingDownloadTray } from './recording-downloads';

const PRIMARY_NAV = [
  { to: '/dashboard', label: 'Dashboard' },
  { to: '/numbers', label: 'Numbers' },
  { to: '/numbers/new', label: 'New number' },
  { to: '/voicemail-drop', label: 'Voicemail drop' },
  { to: '/sms-campaign', label: 'SMS campaign' },
  { to: '/math-house', label: 'Math House' },
];

const SECONDARY_NAV = [
  { to: '/settings', label: 'Settings' },
  { to: '/settings/twilio', label: 'Twilio config' },
  { to: '/settings/diagnostics', label: 'Diagnostics' },
  { to: '/settings/security', label: 'Security' },
];

function navClass({ isActive }: { isActive: boolean }) {
  return `block rounded px-2 py-1.5 text-sm ${
    isActive ? 'bg-slate-900 text-white' : 'text-slate-700 hover:bg-slate-100'
  }`;
}

export function AppLayout() {
  const [mobileOpen, setMobileOpen] = useState(false);
  const { user, logout } = useAuthStore();
  // The iPhone Home Screen app shows the console at the desktop layout too.
  useHomeScreenDesktopLayout();

  return (
    <div className="flex min-h-full flex-col bg-slate-50">
      {/* The Home Screen app draws the page under the iPhone status bar
          (black-translucent), whose clock and battery are white. Keep a dark
          strip behind them and start the header below it. Zero height in a
          browser tab, where the safe-area insets are 0. */}
      <div aria-hidden="true" className="h-[var(--safe-top)] shrink-0" />
      <div
        aria-hidden="true"
        className="fixed inset-x-0 top-0 z-[60] h-[var(--safe-top)] bg-[#0b1220]"
      />
      <header className="flex items-center gap-2 border-b border-slate-200 bg-white px-3 py-2 md:px-6">
        <button
          type="button"
          onClick={() => setMobileOpen((v) => !v)}
          className="rounded border border-slate-300 px-2 py-1 text-xs md:hidden"
          aria-label="Toggle navigation"
        >
          ☰
        </button>
        <span className="text-sm font-semibold tracking-tight">pstn-twilio</span>
        <div className="ml-2 hidden md:block">
          <NumberSwitcher />
        </div>
        <div className="ml-auto flex items-center gap-3">
          <ConnectionStatusBar />
          {user ? (
            <div className="flex items-center gap-2 text-xs">
              <span className="hidden text-slate-600 sm:inline">{user.email}</span>
              <button
                type="button"
                onClick={() => logout()}
                className="rounded border border-slate-300 px-2 py-1 hover:bg-slate-100"
              >
                Sign out
              </button>
            </div>
          ) : null}
        </div>
      </header>

      <div className="flex flex-1">
        <aside
          className={`${
            mobileOpen ? 'block' : 'hidden'
          } w-full border-b border-slate-200 bg-white p-4 md:block md:w-56 md:shrink-0 md:border-b-0 md:border-r`}
        >
          <div className="mb-3 md:hidden">
            <NumberSwitcher />
          </div>
          <nav className="flex flex-col gap-1">
            {PRIMARY_NAV.map((item) => (
              <NavLink
                key={item.to}
                to={item.to}
                end={item.to === '/dashboard'}
                onClick={() => setMobileOpen(false)}
                className={navClass}
              >
                {item.label}
              </NavLink>
            ))}
            <hr className="my-2 border-slate-100" />
            {SECONDARY_NAV.map((item) => (
              <NavLink
                key={item.to}
                to={item.to}
                end={item.to === '/settings'}
                onClick={() => setMobileOpen(false)}
                className={navClass}
              >
                {item.label}
              </NavLink>
            ))}
          </nav>
          <p className="mt-6 text-[11px] leading-snug text-slate-500">
            WhatsApp compatibility is not guaranteed. Some VoIP, toll-free, landline, or virtual
            numbers may be unsupported by WhatsApp/Meta.
          </p>
        </aside>

        <main className="min-w-0 flex-1 p-4 pb-[calc(var(--safe-bottom)+1rem)] md:p-6 md:pb-[calc(var(--safe-bottom)+1.5rem)]">
          <Outlet />
        </main>
      </div>
      <RecordingDownloadTray />
      <IncomingCallPopup />
    </div>
  );
}
