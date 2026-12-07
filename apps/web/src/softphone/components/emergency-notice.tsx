/**
 * The emergency-calling notice.
 *
 * This is a permanent, non-dismissible statement rather than a toast, because the
 * consequence of missing it is the worst failure this platform can have: a user who
 * believes they can dial 911 and cannot. See `docs/softphone/01-ARCHITECTURE.md` AD-4.
 */
export function EmergencyNotice({ text, compact = false }: { text: string; compact?: boolean }) {
  if (compact) {
    // Same statement, verbatim, in less space: for pages where dialling is the
    // main task and the notice must stay visible without pushing the keypad down.
    return (
      <div
        role="note"
        aria-label="Emergency calling is not available"
        className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-900"
      >
        <span className="font-semibold">Emergency calling is not available on this line.</span>
        {text ? <span className="text-rose-800"> {text}</span> : null}
      </div>
    );
  }
  return (
    <div
      role="note"
      aria-label="Emergency calling is not available"
      className="rounded-lg border border-rose-300 bg-rose-50 px-4 py-3 text-sm text-rose-900"
    >
      <p className="font-semibold">Emergency calling is not available on this line</p>
      <p className="mt-1 text-rose-800">{text}</p>
      <p className="mt-1 text-xs text-rose-700">
        This line reaches US and Canada business numbers only, and it has no registered dispatchable
        location, so there is no compliant emergency route. The dialer refuses emergency numbers
        rather than attempting them.
      </p>
    </div>
  );
}

/** Shown wherever dialing is offered, so the scope is never guessed at. */
export function DialingScopeNotice() {
  return (
    <p className="text-xs text-slate-500">
      Calls can only be placed to US and Canada numbers (NANPA). International numbers are refused
      before a call is placed — including Austrian numbers.
    </p>
  );
}
