import { useEffect, useState } from 'react';
import { Navigate, Outlet, useLocation } from 'react-router-dom';

import { api, ApiError } from '../lib/api-client';
import { useAuthStore } from '../lib/auth-store';

export function RequireAuth() {
  const location = useLocation();
  const { token, user, setUser, logout, setStatus } = useAuthStore();
  const [validatedToken, setValidatedToken] = useState<string | null>(null);

  useEffect(() => {
    if (!token) {
      setValidatedToken(null);
      return;
    }
    let cancelled = false;
    setStatus('loading');
    api.auth
      .me()
      .then((u) => {
        if (cancelled) return;
        setUser(u);
        setStatus('authenticated');
        setValidatedToken(token);
      })
      .catch((err) => {
        if (cancelled) return;
        if (err instanceof ApiError && (err.status === 401 || err.status === 403)) logout();
        else {
          setStatus('authenticated'); // transient error — keep token, user can retry
          setValidatedToken(token);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [token, setUser, setStatus, logout]);

  if (!token) {
    return <Navigate to="/login" replace state={{ from: location.pathname + location.search }} />;
  }
  if (validatedToken !== token) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-slate-50 text-sm text-slate-600">
        Checking session...
      </div>
    );
  }
  // Voice app accounts only see the voice app; everyone else only the console.
  const inVoiceApp = location.pathname === '/voice' || location.pathname.startsWith('/voice/');
  // The FreeSWITCH + BulkVS portal is a THIRD area. It is not derived from
  // `experience`, so neither of the two redirects below may fire while it is open:
  // a voice-app account and a console account can both be granted softphone access,
  // and the server's SoftphoneAccessGuard is what decides whether they may use it.
  const inSoftphone =
    location.pathname === '/softphone' || location.pathname.startsWith('/softphone/');
  if (inSoftphone) return <Outlet />;
  // The SignalWire portal is a FOURTH area with the same rule: never redirected by
  // `experience`; the SignalWire API decides who may use it.
  const inSignalwire =
    location.pathname === '/signalwire' || location.pathname.startsWith('/signalwire/');
  if (inSignalwire) return <Outlet />;
  // The VoIP.ms and Telnyx portals are the FIFTH and SIXTH areas, same rule again:
  // `experience` never redirects them, and the API decides who may see a number.
  // Without these two blocks a voice-app account would be bounced to /voice before
  // the portal could render its own "not registered" state.
  const inVoipms = location.pathname === '/voipms' || location.pathname.startsWith('/voipms/');
  if (inVoipms) return <Outlet />;
  const inTelnyx = location.pathname === '/telnyx' || location.pathname.startsWith('/telnyx/');
  if (inTelnyx) return <Outlet />;
  // The Magenta eSIM page (/magenta). It has no carrier credentials to gate — the
  // Google Sheet it writes to is the account's — but a voice-app account must not be
  // bounced away from it either, for the same reason as the portals above.
  const inMagenta = location.pathname === '/magenta' || location.pathname.startsWith('/magenta/');
  if (inMagenta) return <Outlet />;
  if (user?.experience === 'voice' && !inVoiceApp) {
    return <Navigate to="/voice" replace />;
  }
  if (user?.experience !== 'voice' && inVoiceApp) {
    return <Navigate to="/dashboard" replace />;
  }
  return <Outlet />;
}
