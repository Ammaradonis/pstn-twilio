import { Link } from 'react-router-dom';

import { formatPhone } from '../../lib/format';
import type { MagentaLine } from '../lib/magenta-line';
import { detectCallHandoff, handoffHint } from '../lib/tel-link';

const HANDOFF_LABEL = {
  iphone: 'iPhone',
  ipad: 'iPad',
  android: 'Android',
  mac: 'Mac',
  windows: 'Windows PC',
  other: 'this device',
} as const;

function Pill({ label, tone }: { label: string; tone: 'ok' | 'pending' | 'neutral' }) {
  const className =
    tone === 'ok'
      ? 'bg-emerald-100 text-emerald-700'
      : tone === 'pending'
        ? 'bg-amber-100 text-amber-800'
        : 'bg-slate-100 text-slate-600';
  return (
    <span
      className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium ${className}`}
    >
      {label}
    </span>
  );
}

/**
 * Stands where every other Dial page shows "Device readiness". There is no WebRTC
 * device here, no registration and no microphone: the one thing to be ready is the
 * number, and the call is placed by the phone app the `tel:` link opens.
 */
export function MagentaLineReadiness({ line }: { line: MagentaLine }) {
  const handoff =
    typeof navigator === 'undefined' ? 'other' : detectCallHandoff(navigator.userAgent);

  return (
    <div className="rounded border border-slate-200 bg-white p-4">
      <h2 className="text-sm font-semibold text-slate-700">Line readiness</h2>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <Pill
          label={line.e164 ? 'eSIM line ready' : 'No Magenta number yet'}
          tone={line.e164 ? 'ok' : 'pending'}
        />
        <Pill label={`Calls go out on ${HANDOFF_LABEL[handoff]}`} tone="ok" />
        <Pill label="No browser audio" tone="neutral" />
        <Pill label="No recording" tone="neutral" />
      </div>
      {line.e164 ? (
        <p className="mt-2 text-xs text-slate-500">
          Caller ID: <span className="font-mono">{formatPhone(line.e164)}</span> — the number on the
          eSIM, so the call is inside your Magenta flat rate.
        </p>
      ) : (
        <p className="mt-2 text-xs text-amber-800">
          <Link to="/magenta/settings" className="underline">
            Set your Magenta number
          </Link>{' '}
          once and every call from this page shows it.
        </p>
      )}
      <p className="mt-1 text-xs text-slate-500">{handoffHint(handoff)}</p>
    </div>
  );
}
