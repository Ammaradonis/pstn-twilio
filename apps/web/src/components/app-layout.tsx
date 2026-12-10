import { Outlet } from 'react-router-dom';

import { ConnectionStatusBar } from './connection-status';
import { ConsoleShell, type ShellNavItem } from './console-shell';
import { IncomingCallPopup } from './incoming-call-popup';
import { NumberSwitcher } from './number-switcher';
import { RecordingDownloadTray } from './recording-downloads';

const PRIMARY_NAV: ShellNavItem[] = [
  { to: '/dashboard', label: 'Dashboard', end: true },
  { to: '/numbers', label: 'Numbers' },
  { to: '/numbers/new', label: 'New number' },
  { to: '/voicemail-drop', label: 'Voicemail drop' },
  { to: '/sms-campaign', label: 'SMS campaign' },
  { to: '/math-house', label: 'Math House' },
  { to: '/jobs', label: 'Jobs' },
];

const SECONDARY_NAV: ShellNavItem[] = [
  { to: '/settings', label: 'Settings', end: true },
  { to: '/settings/twilio', label: 'Twilio config' },
  { to: '/settings/diagnostics', label: 'Diagnostics' },
  { to: '/settings/security', label: 'Security' },
];

/** The Twilio console: the shared frame with Twilio's numbers, pills and pages. */
export function AppLayout() {
  return (
    <ConsoleShell
      switcher={<NumberSwitcher />}
      status={<ConnectionStatusBar />}
      primaryNav={PRIMARY_NAV}
      secondaryNav={SECONDARY_NAV}
      sidebarNote={
        <p className="mt-6 text-[11px] leading-snug text-slate-500">
          WhatsApp compatibility is not guaranteed. Some VoIP, toll-free, landline, or virtual
          numbers may be unsupported by WhatsApp/Meta.
        </p>
      }
      overlays={
        <>
          <RecordingDownloadTray />
          <IncomingCallPopup />
        </>
      }
    >
      <Outlet />
    </ConsoleShell>
  );
}
