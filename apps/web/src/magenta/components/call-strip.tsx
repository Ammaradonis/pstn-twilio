import { formatPhone } from '../../lib/format';
import type { UseMagentaPhone } from '../hooks/use-magenta-phone';
import { telUrl } from '../lib/tel-link';

/**
 * The live call, while the phone app has it.
 *
 * There is nothing to mute, hold or hang up here: the audio never enters this page.
 * What the page can do is be honest about that, show how long the call has been out,
 * and take the answer to "is it over?" when the user comes back — including on a PC,
 * where Phone Link took the call and this tab never went to the background.
 */
export function MagentaCallStrip({ phone }: { phone: UseMagentaPhone }) {
  const session = phone.session;
  if (!session) return null;
  const clock = `${Math.floor(phone.awaySeconds / 60)}:${String(phone.awaySeconds % 60).padStart(2, '0')}`;

  return (
    <div
      role="status"
      aria-live="polite"
      className="rounded border border-emerald-300 bg-emerald-50 p-3"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-sm font-semibold text-emerald-900">
            Call in progress on your Magenta eSIM
          </p>
          <p className="mt-0.5 text-sm text-emerald-800">
            <span className="font-mono">{formatPhone(session.destinationE164)}</span> — sound, mute
            and hang-up are in the Phone app.
          </p>
        </div>
        <output
          aria-label="Time on the call"
          className="shrink-0 font-mono text-lg text-emerald-900"
        >
          {clock}
        </output>
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={phone.finish}
          className="rounded bg-emerald-600 px-3 py-1.5 text-sm font-semibold text-white hover:bg-emerald-700"
        >
          Call finished
        </button>
        <button
          type="button"
          onClick={phone.cancel}
          className="rounded border border-emerald-300 bg-white px-3 py-1.5 text-sm font-medium text-emerald-900 hover:bg-emerald-100"
        >
          I didn&apos;t call
        </button>
        <a
          href={telUrl(session.destinationE164)}
          className="ml-auto text-xs font-medium text-emerald-800 underline hover:text-emerald-950"
        >
          Phone app did not open? Open it
        </a>
      </div>
      {phone.error && <p className="mt-1 text-xs text-rose-700">{phone.error}</p>}
    </div>
  );
}
