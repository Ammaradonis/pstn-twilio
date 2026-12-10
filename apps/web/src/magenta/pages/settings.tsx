import { useEffect, useState } from 'react';

import { SpreadsheetPicker } from '../../components/spreadsheet-picker';
import { formatPhone } from '../../lib/format';
import { clearCalls, readCalls } from '../lib/call-log';
import { useMagentaLine } from '../lib/magenta-line';
import { useSheetTarget } from '../lib/sheets';
import { detectCallHandoff, handoffHint } from '../lib/tel-link';

/**
 * Settings: the number, what a Call tap does on this device, and the sheet the statuses
 * go to. The number is not in this repository — it is typed here once and stays in this
 * browser — so the same page works on the iPhone and on the PC without embedding it.
 */
export function MagentaSettingsPage() {
  const { line, save, clear } = useMagentaLine();
  const target = useSheetTarget();
  const [draft, setDraft] = useState('');
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [calls, setCalls] = useState(() => readCalls());
  const handoff =
    typeof navigator === 'undefined' ? 'other' : detectCallHandoff(navigator.userAgent);

  useEffect(() => {
    setCalls(readCalls());
  }, []);

  function submit(event: React.FormEvent) {
    event.preventDefault();
    const result = save(draft);
    setMessage(
      result.ok
        ? { ok: true, text: `Saved: calls from this page show ${formatPhone(result.e164)}.` }
        : { ok: false, text: result.error },
    );
    if (result.ok) setDraft('');
  }

  return (
    <section className="space-y-4">
      <header>
        <h1 className="text-2xl font-semibold">Settings</h1>
        <p className="mt-1 text-sm text-slate-600">
          The Magenta eSIM page has no account of its own: it uses your existing Magenta line and
          the Google Sheet you already work from.
        </p>
      </header>

      <form onSubmit={submit} className="space-y-2 rounded border border-slate-200 bg-white p-4">
        <h2 className="text-sm font-semibold text-slate-700">Your Magenta number</h2>
        <p className="text-xs text-slate-500">
          The number on the eSIM. It is stored in this browser only — it is never sent to a server
          and it is not in the code — so enter it once per device.
        </p>
        {line.e164 ? (
          <p className="text-sm text-slate-800">
            Current: <span className="font-mono">{formatPhone(line.e164)}</span>{' '}
            <button
              type="button"
              onClick={() => {
                clear();
                setMessage({ ok: true, text: 'Number removed from this browser.' });
              }}
              className="ml-2 text-xs text-rose-700 underline"
            >
              remove
            </button>
          </p>
        ) : (
          <p className="text-sm text-amber-800">No number set yet: the Call button stays off.</p>
        )}
        <div className="flex flex-wrap gap-2">
          <input
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            placeholder="0664 1234567"
            inputMode="tel"
            aria-label="Magenta number"
            className="min-w-0 flex-1 rounded border border-slate-300 px-3 py-2 font-mono text-sm focus:border-slate-500 focus:outline-none"
          />
          <button
            type="submit"
            disabled={draft.trim() === ''}
            className="rounded bg-slate-900 px-4 py-2 text-sm font-semibold text-white hover:bg-slate-800 disabled:opacity-60"
          >
            Save
          </button>
        </div>
        {message && (
          <p
            role="status"
            className={`text-xs ${message.ok ? 'text-emerald-700' : 'text-rose-700'}`}
          >
            {message.text}
          </p>
        )}
      </form>

      <div className="space-y-2 rounded border border-slate-200 bg-white p-4">
        <h2 className="text-sm font-semibold text-slate-700">What a Call tap does here</h2>
        <p className="text-sm text-slate-700">{handoffHint(handoff)}</p>
        <ul className="list-disc space-y-1 pl-5 text-xs text-slate-600">
          <li>
            The call is placed by the phone app on your Magenta eSIM: your own number, inside your
            flat rate, no per-minute charge and nothing to register.
          </li>
          <li>
            This page cannot carry the audio, mute, hang up or record. Every call needs your own
            tap, which keeps it ordinary use of your own phone.
          </li>
          <li>
            When you come back, the page asks how the call went and writes the status into the
            Google Sheet row, exactly like the Twilio Dial page.
          </li>
        </ul>
      </div>

      <div className="space-y-2 rounded border border-slate-200 bg-white p-4">
        <h2 className="text-sm font-semibold text-slate-700">Sheet target</h2>
        <p className="text-xs text-slate-500">
          The tab whose numbers the Contacts page lists and whose rows the post-call statuses
          update. The list is the job portal&apos;s own Google account, so these are the workbooks
          it can open.
        </p>
        <SpreadsheetPicker
          spreadsheetId={target.spreadsheetId}
          sheetTitle={target.sheetTitle}
          portal="magenta"
          onSpreadsheetChange={target.setSpreadsheet}
          onSheetTitleChange={target.setSheetTitle}
        />
        {target.spreadsheetId ? (
          <p className="text-xs text-slate-600">
            {target.spreadsheetName ?? target.spreadsheetId}
            {target.sheetTitle ? ` · ${target.sheetTitle}` : ' · no tab chosen'}
          </p>
        ) : (
          <p className="text-xs text-amber-800">
            No spreadsheet chosen yet. Connect the Job Portal Google account in the console settings
            if the list is empty.
          </p>
        )}
      </div>

      <div className="space-y-2 rounded border border-slate-200 bg-white p-4">
        <h2 className="text-sm font-semibold text-slate-700">Call history in this browser</h2>
        <p className="text-xs text-slate-500">
          {calls.length.toLocaleString()} calls kept in this browser. They feed Recall, the
          &quot;dialed before&quot; warning and the Outbound performance card; the Sheet is the
          shared record across devices.
        </p>
        <button
          type="button"
          disabled={calls.length === 0}
          onClick={() => {
            if (!window.confirm('Delete every call in this browser’s history?')) return;
            clearCalls();
            setCalls(readCalls());
          }}
          className="rounded border border-rose-300 px-3 py-1.5 text-sm font-medium text-rose-700 hover:bg-rose-50 disabled:cursor-not-allowed disabled:opacity-60"
        >
          Clear history
        </button>
      </div>
    </section>
  );
}
