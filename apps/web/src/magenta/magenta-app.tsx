import { useEffect } from 'react';
import { NavLink, Navigate, Route, Routes } from 'react-router-dom';

import { MathHousePage } from '../components/math-house';
import { formatPhone } from '../lib/format';

import { useMagentaLine } from './lib/magenta-line';
import { MagentaContactsPage } from './pages/contacts';
import { MagentaDialPage } from './pages/dial';
import { MagentaHistoryPage } from './pages/history';
import { MagentaSettingsPage } from './pages/settings';

/**
 * The Magenta eSIM portal, mounted at `/magenta/*`.
 *
 * Its own area, outside AppLayout and outside /voice, like the carrier portals: the
 * `experience` on the account must never redirect it, because this page places no call
 * of its own — it hands numbers to the iPhone, which dials them on the Magenta eSIM
 * inside the flat rate the user already pays for. Nothing here needs a carrier
 * credential, a SIP registration or a second SIM.
 */

// Absolute paths on purpose. The header sits outside <Routes>, so a relative
// "settings" would resolve against the current URL ("/magenta/dial/settings"),
// miss every route, and the catch-all below would then append "dial" on each
// redirect — the runaway path /magenta/dial/settings/dial/dial/…
const NAV = [
  { to: '/magenta/dial', label: 'Dial' },
  { to: '/magenta/contacts', label: 'Contacts' },
  { to: '/magenta/history', label: 'History' },
  { to: '/magenta/settings', label: 'Settings' },
  { to: '/magenta/math-house', label: 'Math House' },
] as const;

export function MagentaApp() {
  const { line } = useMagentaLine();

  // "Add to Home Screen" on the iPhone should open the Magenta page, not the console.
  // The shell already links a manifest; its href is swapped for as long as this page is
  // open, so the browser is never handed two of them.
  useEffect(() => {
    const existing = document.querySelector<HTMLLinkElement>('link[rel="manifest"]');
    const created = existing === null;
    const link = existing ?? document.createElement('link');
    const previousHref = link.getAttribute('href');
    if (created) {
      link.rel = 'manifest';
      document.head.appendChild(link);
    }
    link.href = '/magenta.webmanifest';
    const previousTitle = document.title;
    document.title = 'Magenta eSIM · Softphone';
    return () => {
      if (created) link.remove();
      else if (previousHref) link.href = previousHref;
      document.title = previousTitle;
    };
  }, []);

  // The page is the product here: a dead route should land on the dial pad.
  return (
    <div className="min-h-screen bg-slate-50">
      <header className="border-b border-slate-200 bg-white">
        <div className="mx-auto max-w-3xl px-4 py-3">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <div>
              <p className="text-sm font-semibold text-slate-900">Softphone</p>
              <p className="text-xs font-semibold uppercase tracking-wide text-pink-700">
                Magenta eSIM
              </p>
            </div>
            <p className="text-xs text-slate-500">
              {line.e164 ? (
                <>
                  Caller ID{' '}
                  <span className="font-mono text-slate-700">{formatPhone(line.e164)}</span>
                </>
              ) : (
                <NavLink to="/magenta/settings" className="underline">
                  Set your Magenta number
                </NavLink>
              )}
            </p>
          </div>
          <nav aria-label="Magenta eSIM sections" className="mt-2 flex flex-wrap gap-1 text-sm">
            {NAV.map((item) => (
              <NavLink
                key={item.to}
                to={item.to}
                className={({ isActive }) =>
                  `rounded px-3 py-1.5 font-medium ${
                    isActive ? 'bg-pink-700 text-white' : 'text-slate-700 hover:bg-slate-100'
                  }`
                }
              >
                {item.label}
              </NavLink>
            ))}
            <a
              href="/dashboard"
              className="ml-auto rounded border border-slate-300 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
            >
              Console
            </a>
          </nav>
        </div>
      </header>

      <main className="mx-auto max-w-3xl px-4 py-6">
        <Routes>
          <Route index element={<Navigate to="/magenta/dial" replace />} />
          <Route path="dial" element={<MagentaDialPage />} />
          <Route path="contacts" element={<MagentaContactsPage />} />
          <Route path="history" element={<MagentaHistoryPage />} />
          <Route path="settings" element={<MagentaSettingsPage />} />
          <Route path="math-house" element={<MathHousePage softphone="magenta" />} />
          {/* Absolute, so an unknown path lands on the dial pad and stays there. */}
          <Route path="*" element={<Navigate to="/magenta/dial" replace />} />
        </Routes>
      </main>
    </div>
  );
}
