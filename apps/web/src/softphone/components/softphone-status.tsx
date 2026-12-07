import type { UseSoftphoneDevice } from '../hooks/use-softphone-device';
import { statusItems, type StatusTone } from '../lib/dial-readiness';

/**
 * The live status strip at the top of the Dial page. Six independent facts,
 * each from the SIP stack or the browser on this tab, never from whether a
 * server port answers.
 */

const TONES: Record<StatusTone, { dot: string; text: string }> = {
  ok: { dot: 'bg-emerald-500', text: 'text-emerald-800' },
  pending: { dot: 'bg-amber-400', text: 'text-amber-800' },
  bad: { dot: 'bg-rose-500', text: 'text-rose-800' },
  neutral: { dot: 'bg-slate-300', text: 'text-slate-600' },
};

export interface SoftphoneStatusProps {
  device: UseSoftphoneDevice;
  /** Owners and admins also see the technical detail of a failure. */
  showTechnicalDetail: boolean;
}

export function SoftphoneStatus({ device, showTechnicalDetail }: SoftphoneStatusProps) {
  const items = statusItems(device);
  const canReconnect = !device.starting && device.call.state === 'none';
  const needsAttention =
    device.manualReconnectRequired ||
    device.registrationState === 'failed' ||
    device.socketState === 'disconnected' ||
    device.micPermission === 'denied' ||
    device.problem !== null;

  const message =
    device.problem?.message ??
    (device.micPermission === 'denied' || device.micPermission === 'unavailable'
      ? device.micError
      : null) ??
    (device.bootstrap && !device.bootstrap.ready
      ? 'The softphone is not fully set up on the server yet.'
      : null) ??
    (device.manualReconnectRequired ? device.error : null);

  return (
    <section
      aria-label="Softphone status"
      className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm"
    >
      <ul className="grid grid-cols-2 gap-px border-b border-slate-200 bg-slate-200 sm:grid-cols-3 lg:grid-cols-6">
        {items.map((item) => {
          const tone = TONES[item.tone];
          return (
            <li
              key={item.id}
              className="min-w-0 bg-white px-4 py-3"
              data-testid={`status-${item.id}`}
              data-tone={item.tone}
            >
              <p className="text-[11px] font-medium uppercase tracking-wide text-slate-500">
                {item.label}
              </p>
              <p className={`mt-1 flex items-center gap-1.5 text-sm font-semibold ${tone.text}`}>
                <span aria-hidden className={`h-2 w-2 shrink-0 rounded-full ${tone.dot}`} />
                <span className="truncate">{item.value}</span>
              </p>
              {item.detail && (
                <p className="mt-0.5 truncate text-xs text-slate-500" title={item.detail}>
                  {item.detail}
                </p>
              )}
            </li>
          );
        })}
      </ul>

      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3">
        <p className="text-xs text-slate-600">
          Extension{' '}
          <span className="font-mono text-slate-900">{device.sipUsername ?? 'not issued'}</span>
        </p>
        {device.credentialExpiresAt && (
          <p className="text-xs text-slate-500">
            Credential renews before{' '}
            {new Date(device.credentialExpiresAt).toLocaleTimeString([], {
              hour: '2-digit',
              minute: '2-digit',
            })}
          </p>
        )}
        <button
          type="button"
          onClick={() => void device.reconnect()}
          disabled={!canReconnect}
          className={`ml-auto rounded-lg px-3 py-1.5 text-xs font-semibold focus:outline-none focus-visible:ring-2 focus-visible:ring-slate-900 focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50 ${
            needsAttention
              ? 'bg-slate-900 text-white hover:bg-slate-800'
              : 'border border-slate-300 text-slate-700 hover:bg-slate-50'
          }`}
        >
          {device.starting ? 'Connecting…' : 'Reconnect'}
        </button>
      </div>

      {message && (
        <div
          role="alert"
          className="border-t border-rose-100 bg-rose-50 px-4 py-3 text-sm text-rose-900"
        >
          <p>{message}</p>
          {device.bootstrap && !device.bootstrap.ready && device.diagnosticNote && (
            <p className="mt-1 text-xs text-rose-800">{device.diagnosticNote}</p>
          )}
          {showTechnicalDetail && (device.problem?.detail || device.linkDetail) && (
            <details className="mt-2 text-xs text-rose-800">
              <summary className="cursor-pointer select-none font-medium">Technical detail</summary>
              {device.problem?.detail && <p className="mt-1 font-mono">{device.problem.detail}</p>}
              {device.linkDetail && <p className="mt-1 font-mono">SIP: {device.linkDetail}</p>}
            </details>
          )}
        </div>
      )}
    </section>
  );
}
