import { useState, type ReactNode } from 'react';
import { NavLink } from 'react-router-dom';

import { useAuthStore } from '../lib/auth-store';
import { useHomeScreenDesktopLayout } from '../lib/desktop-site';

export interface ShellNavItem {
  to: string;
  label: string;
  /** Highlighted on this exact path only, not on the paths under it. */
  end?: boolean;
}

function navClass({ isActive }: { isActive: boolean }) {
  return `block rounded px-2 py-1.5 text-sm ${
    isActive ? 'bg-slate-900 text-white' : 'text-slate-700 hover:bg-slate-100'
  }`;
}

/**
 * The frame of the Twilio console: header (name, line switcher, connection pills,
 * account), the sidebar and the page area. The SignalWire softphone wears the same
 * frame, so the two look and work alike; only the slots differ.
 */
export function ConsoleShell({
  switcher,
  status,
  primaryNav,
  secondaryNav,
  sidebarNote,
  overlays,
  children,
}: {
  /** Picks the line the pages act on, e.g. the active Twilio number. */
  switcher: ReactNode;
  /** The connection pills at the right of the header. */
  status: ReactNode;
  primaryNav: ShellNavItem[];
  secondaryNav: ShellNavItem[];
  /** Small print under the sidebar navigation. */
  sidebarNote?: ReactNode;
  /** Rendered after the frame, e.g. trays and popups. */
  overlays?: ReactNode;
  children: ReactNode;
}) {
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
        <div className="ml-2 hidden md:block">{switcher}</div>
        <div className="ml-auto flex items-center gap-3">
          {status}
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
          <div className="mb-3 md:hidden">{switcher}</div>
          <nav className="flex flex-col gap-1">
            {primaryNav.map((item) => (
              <NavLink
                key={item.to}
                to={item.to}
                end={item.end ?? false}
                onClick={() => setMobileOpen(false)}
                className={navClass}
              >
                {item.label}
              </NavLink>
            ))}
            <hr className="my-2 border-slate-100" />
            {secondaryNav.map((item) => (
              <NavLink
                key={item.to}
                to={item.to}
                end={item.end ?? false}
                onClick={() => setMobileOpen(false)}
                className={navClass}
              >
                {item.label}
              </NavLink>
            ))}
          </nav>
          {sidebarNote}
        </aside>

        <main className="min-w-0 flex-1 p-4 pb-[calc(var(--safe-bottom)+1rem)] md:p-6 md:pb-[calc(var(--safe-bottom)+1.5rem)]">
          {children}
        </main>
      </div>
      {overlays}
    </div>
  );
}
