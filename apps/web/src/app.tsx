import { lazy, Suspense } from 'react';
import { Navigate, Route, Routes } from 'react-router-dom';

import { AppLayout } from './components/app-layout';
import { MathHousePage } from './components/math-house';
import { RequireAuth } from './components/require-auth';
import { AnswerPage } from './pages/answer';
import { CallsPage } from './pages/calls';
import { Dashboard } from './pages/dashboard';
import { DialPage } from './pages/dial';
import { JobsPage } from './pages/jobs';
import { Login } from './pages/login';
import { MessagesPage } from './pages/messages';
import { NotFound } from './pages/not-found';
import { NumberDetail } from './pages/number-detail';
import { NumberNew } from './pages/number-new';
import { Numbers } from './pages/numbers';
import { RecordingsPage } from './pages/recordings';
import { Settings } from './pages/settings';
import { SettingsDiagnostics } from './pages/settings-diagnostics';
import { SettingsSecurity } from './pages/settings-security';
import { SettingsSheets } from './pages/settings-sheets';
import { SettingsTwilio } from './pages/settings-twilio';
import { SmsCampaignPage } from './pages/sms-campaign';
import { VoicemailDropPage } from './pages/voicemail-drop';

// Only voice app accounts download the voice app.
const VoiceApp = lazy(() => import('./voice/voice-app').then((m) => ({ default: m.VoiceApp })));
// The independent FreeSWITCH + BulkVS portal. Code-split for the same reason: a
// console-only account never downloads the SIP runtime.
const SoftphoneApp = lazy(() =>
  import('./softphone/softphone-app').then((m) => ({ default: m.SoftphoneApp })),
);
// The independent SignalWire portal: a third area with its own API, call server and
// SIP runtime. Code-split so no other page downloads it.
const SignalwireApp = lazy(() =>
  import('./signalwire/signalwire-app').then((m) => ({ default: m.SignalwireApp })),
);
// The two carrier softphones built on the existing FreeSWITCH platform. Code-split
// like the others, and separate entries so a Telnyx user never downloads the VoIP.ms
// client (and vice versa).
const VoipmsApp = lazy(() => import('./voipms/voipms-app').then((m) => ({ default: m.VoipmsApp })));
const TelnyxApp = lazy(() => import('./telnyx/telnyx-app').then((m) => ({ default: m.TelnyxApp })));
// The Magenta eSIM page: no carrier credentials and no SIP runtime at all — it hands
// numbers to the iPhone's Phone app with a tel: link. Code-split so no other page
// downloads it.
const MagentaApp = lazy(() =>
  import('./magenta/magenta-app').then((m) => ({ default: m.MagentaApp })),
);

export function App() {
  return (
    <Routes>
      <Route path="/login" element={<Login />} />

      <Route element={<RequireAuth />}>
        <Route
          path="/voice/*"
          element={
            <Suspense fallback={<div className="min-h-screen bg-white" />}>
              <VoiceApp />
            </Suspense>
          }
        />
        {/* Its own area, outside AppLayout and outside /voice. Access is gated by
            User.softphoneAccess on the server; the router only decides where to render. */}
        <Route
          path="/softphone/*"
          element={
            <Suspense fallback={<div className="min-h-screen bg-white" />}>
              <SoftphoneApp />
            </Suspense>
          }
        />
        {/* Its own area too. Access is decided by the SignalWire API (OWNER, or a
            signalwire_access grant); the router only decides where to render. */}
        <Route
          path="/signalwire/*"
          element={
            <Suspense fallback={<div className="min-h-screen bg-white" />}>
              <SignalwireApp />
            </Suspense>
          }
        />
        {/* The two carrier portals. Each has its own API namespace on the same server
            and its own SIP registration; the router only decides where to render. */}
        <Route
          path="/voipms/*"
          element={
            <Suspense fallback={<div className="min-h-screen bg-white" />}>
              <VoipmsApp />
            </Suspense>
          }
        />
        <Route
          path="/telnyx/*"
          element={
            <Suspense fallback={<div className="min-h-screen bg-white" />}>
              <TelnyxApp />
            </Suspense>
          }
        />
        {/* The Magenta eSIM page. Nothing on it registers as a carrier endpoint: it
            hands numbers to the iPhone's Phone app, so `experience` must never
            redirect it either. */}
        <Route
          path="/magenta/*"
          element={
            <Suspense fallback={<div className="min-h-screen bg-white" />}>
              <MagentaApp />
            </Suspense>
          }
        />
        <Route element={<AppLayout />}>
          <Route path="/" element={<Navigate to="/dashboard" replace />} />
          <Route path="/dashboard" element={<Dashboard />} />
          <Route path="/numbers" element={<Numbers />} />
          <Route path="/numbers/new" element={<NumberNew />} />
          <Route path="/numbers/:numberId" element={<NumberDetail />} />
          <Route path="/numbers/:numberId/messages" element={<MessagesPage />} />
          <Route path="/numbers/:numberId/calls" element={<CallsPage />} />
          <Route path="/numbers/:numberId/recordings" element={<RecordingsPage />} />
          <Route path="/numbers/:numberId/answer" element={<AnswerPage />} />
          <Route path="/numbers/:numberId/dial" element={<DialPage />} />
          <Route path="/voicemail-drop" element={<VoicemailDropPage />} />
          <Route path="/sms-campaign" element={<SmsCampaignPage />} />
          <Route path="/math-house" element={<MathHousePage softphone="twilio" />} />
          <Route path="/jobs" element={<JobsPage />} />
          <Route path="/settings" element={<Settings />} />
          <Route path="/settings/twilio" element={<SettingsTwilio />} />
          <Route path="/settings/security" element={<SettingsSecurity />} />
          <Route path="/settings/diagnostics" element={<SettingsDiagnostics />} />
          <Route path="/settings/sheets" element={<SettingsSheets />} />
        </Route>
      </Route>

      <Route path="*" element={<NotFound />} />
    </Routes>
  );
}
