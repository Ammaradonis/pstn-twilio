import { Pill, type PillState } from '../../components/connection-status';
import { formatPhone } from '../../lib/format';
import { isSwCallLive, useSwPhone, type SwPhase } from '../hooks/use-sw-phone';
import type { SwRealtimeState } from '../hooks/use-sw-realtime';
import { useSwLine } from '../lib/sw-line';
import type { SwLinkState } from '../lib/sw-sip';

import { swLinkLabel } from './sw-link-status';

/**
 * The header's line picker: the Twilio console's "Active number" select, over the
 * SignalWire caller IDs. Locked while a call runs, so the caller ID can't change
 * under it.
 */
export function SwLineSwitcher() {
  const phase = useSwPhone((state) => state.phase);
  const callState = useSwPhone((state) => state.call.state);
  const { callerIds, line, setLineId } = useSwLine();

  if (phase === 'idle' || phase === 'loading') {
    return <span className="text-xs text-slate-400">Loading numbers…</span>;
  }
  if (callerIds.length === 0) {
    return (
      <span className="text-xs text-slate-500">
        No SignalWire caller ID is assigned to you yet.
      </span>
    );
  }
  return (
    <label className="flex items-center gap-2 text-xs text-slate-500">
      <span className="hidden sm:inline">Active number</span>
      <select
        value={line?.id ?? ''}
        onChange={(e) => setLineId(e.target.value)}
        disabled={isSwCallLive(callState)}
        // pr-8 keeps the number clear of the dropdown arrow, which the forms
        // plugin draws as a background image in the right padding.
        className="rounded border border-slate-300 bg-white py-1 pl-2 pr-8 font-mono text-xs focus:border-slate-500 focus:outline-none disabled:opacity-60"
      >
        {callerIds.map((c) => (
          <option key={c.id} value={c.id}>
            {formatPhone(c.e164)}
            {c.label ? ` · ${c.label}` : ''}
          </option>
        ))}
      </select>
    </label>
  );
}

function apiPill(phase: SwPhase): PillState {
  if (phase === 'unavailable') return 'down';
  if (phase === 'ready') return 'ok';
  if (phase === 'blocked') return 'warn';
  return phase === 'idle' ? 'idle' : 'warn';
}

function realtimePill(state: SwRealtimeState): PillState {
  if (state === 'connected') return 'ok';
  if (state === 'connecting') return 'warn';
  if (state === 'off') return 'idle';
  return 'down';
}

function phonePill(phase: SwPhase, link: SwLinkState): PillState {
  if (phase !== 'ready') return phase === 'unavailable' ? 'down' : 'idle';
  if (link === 'registered') return 'ok';
  if (link === 'registration-failed' || link === 'disconnected') return 'down';
  return link === 'idle' ? 'idle' : 'warn';
}

/** The Twilio console's connection pills, for the SignalWire API, its live updates and the SIP line. */
export function SwStatusPills({
  phase,
  link,
  realtime,
}: {
  phase: SwPhase;
  link: SwLinkState;
  realtime: SwRealtimeState;
}) {
  return (
    <div className="flex items-center gap-2">
      <Pill label="API" state={apiPill(phase)} />
      <Pill label="Realtime" state={realtimePill(realtime)} />
      <Pill
        label="Phone"
        state={phonePill(phase, link)}
        title={`Phone: ${swLinkLabel(phase, link).text}`}
      />
    </div>
  );
}
