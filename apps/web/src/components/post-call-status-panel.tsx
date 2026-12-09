/**
 * Call status panel on the Dial page. It opens when an outbound call starts, so
 * statuses and notes can be taken during the call, and stays the same panel
 * through hangup.
 *
 * A status is published by choosing it: there is no publish button to press.
 * The cell is written straight away, and choosing again overwrites it, so
 * fixing a mistake costs one click rather than two. Saves are coalesced
 * (lib/latest-save.ts), so four statuses clicked in a row write the final cell
 * once. During a call the choices are held and published the moment the call
 * has a hangup time. The panel writes the statuses, the custom explanation, the
 * caller ID and the school's local hangup time into the sheet row.
 */

import {
  CALL_STATUS_TAGS,
  pickFollowUpTemplate,
  type CallStatusTag,
  type SheetsStatusDto,
} from '@pstn-twilio/shared';
import { useEffect, useId, useMemo, useRef, useState } from 'react';

import { api } from '../lib/api-client';
import { LatestSave, type SaveState } from '../lib/latest-save';

interface PostCallStatusPanelProps {
  /** Stable for the call's whole life, so the panel never remounts mid-draft. */
  callId: string;
  destinationE164: string;
  callerE164: string;
  /** ISO-8601 hangup time; null while the call is still up. */
  callEndedAt: string | null;
  spreadsheetId: string | null;
  sheetTitle: string | null;
  onDismiss: () => void;
  /** True while the panel holds statuses or notes that have not been pushed. */
  onUnsavedChange?: (callId: string, unsaved: boolean) => void;
  /**
   * The chosen statuses, in selection order. Fired when they change, so a line whose
   * call happened outside the browser (the Magenta eSIM line) can close its own record
   * of the call with the same answer that goes to the sheet.
   */
  onStatusesChange?: (tags: readonly CallStatusTag[]) => void;
}

interface Draft {
  selected: CallStatusTag[];
  note: string;
  pushed: SheetsStatusDto | null;
  /** selected + note as last pushed, to tell whether there are unpushed edits. */
  pushedSignature: string | null;
}

/** What gets written: the statuses in selection order and the note. */
interface Publish {
  tags: CallStatusTag[];
  note: string;
}

const DRAFT_PREFIX = 'pstn-twilio.post-call.draft.';
// Typing a note saves once the typing stops; choosing a status never waits.
const NOTE_SAVE_DELAY_MS = 600;

export function postCallDraftKey(callId: string): string {
  return DRAFT_PREFIX + callId;
}

function readDraft(callId: string): Draft {
  try {
    const raw = window.localStorage.getItem(postCallDraftKey(callId));
    if (raw) {
      const d = JSON.parse(raw) as Partial<Draft>;
      return {
        selected: (d.selected ?? []).filter((t): t is CallStatusTag =>
          (CALL_STATUS_TAGS as readonly string[]).includes(t),
        ),
        note: typeof d.note === 'string' ? d.note : '',
        pushed: d.pushed ?? null,
        pushedSignature: d.pushedSignature ?? null,
      };
    }
  } catch {
    /* storage unavailable or corrupt: start empty */
  }
  return { selected: [], note: '', pushed: null, pushedSignature: null };
}

function signature(selected: CallStatusTag[], note: string): string {
  return JSON.stringify([selected, note.trim()]);
}

// Numbers as locals write them: no country code.
function localNumber(e164: string): string {
  if (e164.startsWith('+44')) return `0${e164.slice(3)}`;
  if (e164.startsWith('+1')) return e164.slice(2);
  return e164.replace(/^\+/, '');
}

export function PostCallStatusPanel({
  callId,
  destinationE164,
  callerE164,
  callEndedAt,
  spreadsheetId,
  sheetTitle,
  onDismiss,
  onUnsavedChange,
  onStatusesChange,
}: PostCallStatusPanelProps) {
  const [initial] = useState(() => readDraft(callId));
  const [selected, setSelected] = useState<CallStatusTag[]>(initial.selected);
  const [note, setNote] = useState(initial.note);
  const [pushed, setPushed] = useState<SheetsStatusDto | null>(initial.pushed);
  const [pushedSignature, setPushedSignature] = useState<string | null>(initial.pushedSignature);
  const [saveState, setSaveState] = useState<SaveState>('idle');
  const [saveError, setSaveError] = useState<string | null>(null);
  const noteId = useId();

  const hasWork = selected.length > 0 || note.trim() !== '';
  const unsaved = hasWork && signature(selected, note) !== pushedSignature;
  const noTarget = !spreadsheetId || !sheetTitle;
  const callOver = callEndedAt !== null;

  // The newest values, read at save time, so the saver outlives every render.
  const target = useRef({ spreadsheetId, sheetTitle, callEndedAt, destinationE164, callerE164 });
  target.current = { spreadsheetId, sheetTitle, callEndedAt, destinationE164, callerE164 };

  const saver = useMemo(
    () =>
      new LatestSave<Publish>({
        save: async (value) => {
          const current = target.current;
          if (!current.spreadsheetId || !current.sheetTitle) {
            throw new Error('Choose a spreadsheet and tab under Sheet target first.');
          }
          if (!current.callEndedAt) {
            throw new Error('The status is written once the call has ended.');
          }
          setSaveError(null);
          try {
            const result = await api.sheets.push({
              spreadsheetId: current.spreadsheetId,
              sheetTitle: current.sheetTitle,
              orderedTags: value.tags,
              customNote: value.note.trim() || undefined,
              destinationE164: current.destinationE164,
              callerE164: current.callerE164,
              callEndedAt: current.callEndedAt,
            });
            setPushed(result);
            setPushedSignature(signature(value.tags, value.note));
          } catch (err) {
            setSaveError(err instanceof Error ? err.message : String(err));
            throw err;
          }
        },
        onChange: setSaveState,
      }),
    [],
  );
  useEffect(() => () => saver.cancel(), [saver]);

  useEffect(() => {
    try {
      window.localStorage.setItem(
        postCallDraftKey(callId),
        JSON.stringify({ selected, note, pushed, pushedSignature } satisfies Draft),
      );
    } catch {
      /* the draft still lives in this page */
    }
  }, [callId, selected, note, pushed, pushedSignature]);

  useEffect(() => {
    onUnsavedChange?.(callId, unsaved);
  }, [callId, unsaved, onUnsavedChange]);

  // The selection, once per distinct set of tags: the host may pass a fresh closure on
  // every render, and the chosen statuses are what matters, not the identity.
  const firedSignature = useRef<string | null>(null);
  useEffect(() => {
    const current = selected.join('|');
    if (firedSignature.current === current) return;
    firedSignature.current = current;
    onStatusesChange?.(selected);
  }, [selected, onStatusesChange]);

  const toggle = (tag: CallStatusTag) => {
    setSelected((prev) => (prev.includes(tag) ? prev.filter((t) => t !== tag) : [...prev, tag]));
  };

  // Publish on every change, with no click to make. A status goes out at once;
  // typing in the note waits for a pause. Nothing is sent before the call has a
  // hangup time, or without statuses (the cell starts with them).
  const previous = useRef({ selected: initial.selected, endedAt: callEndedAt });
  useEffect(() => {
    const before = previous.current;
    const statusesChanged =
      before.selected.length !== selected.length ||
      before.selected.some((tag, i) => tag !== selected[i]);
    const callJustEnded = before.endedAt !== callEndedAt;
    previous.current = { selected, endedAt: callEndedAt };

    if (!callEndedAt || selected.length === 0 || noTarget) return;
    if (signature(selected, note) === pushedSignature) return;
    const value = { tags: selected, note };
    if (statusesChanged || callJustEnded) saver.now(value);
    else saver.later(value, NOTE_SAVE_DELAY_MS);
  }, [selected, note, callEndedAt, pushedSignature, noTarget, saver]);

  const dismiss = () => {
    if (unsaved && !window.confirm('Discard the statuses and notes you have not pushed?')) return;
    saver.cancel();
    onDismiss();
  };

  const followUp = selected.length > 0 ? pickFollowUpTemplate(selected) : null;
  const preview = [
    selected.join(', '),
    note.replace(/\s+/g, ' ').trim(),
    `from: ${localNumber(callerE164)}`,
    'time: (their local time)',
  ]
    .filter(Boolean)
    .join(', ');

  return (
    <section
      aria-label="Post-call status"
      className="space-y-3 rounded border border-indigo-200 bg-indigo-50 p-4"
    >
      <div className="flex items-start justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold text-indigo-900">
            {callOver ? (
              <>
                How did the call to{' '}
                <span className="font-mono">{localNumber(destinationE164)}</span> go?
              </>
            ) : (
              <>
                Call to <span className="font-mono">{localNumber(destinationE164)}</span> in
                progress
              </>
            )}
          </h2>
          <p className="text-xs text-indigo-600">
            {callOver
              ? 'Tap every status that applies: it is written to the sheet straight away, and tapping another overwrites it.'
              : 'Take notes now; they are kept when you hang up. Statuses are written as soon as the call ends.'}
          </p>
        </div>
        <button
          type="button"
          onClick={dismiss}
          className="text-xs text-indigo-500 hover:text-indigo-700"
        >
          Dismiss
        </button>
      </div>

      {noTarget && (
        <p className="rounded border border-amber-200 bg-amber-50 px-2 py-1 text-xs text-amber-800">
          Pick a spreadsheet and tab under Sheet target before publishing.
        </p>
      )}

      <div
        className="grid grid-cols-2 gap-2 sm:grid-cols-3"
        role="group"
        aria-label="Call statuses"
      >
        {CALL_STATUS_TAGS.map((tag) => {
          const order = selected.indexOf(tag) + 1;
          return (
            <button
              key={tag}
              type="button"
              aria-pressed={order > 0}
              onClick={() => toggle(tag)}
              className={`relative min-h-11 rounded-lg px-3 py-2 text-left text-sm font-medium transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 ${
                order > 0
                  ? 'bg-indigo-600 text-white shadow-sm'
                  : 'border border-indigo-200 bg-white text-indigo-800 hover:bg-indigo-100'
              }`}
            >
              {tag}
              {order > 0 && (
                <span
                  aria-hidden="true"
                  className="absolute -right-1.5 -top-1.5 flex h-5 w-5 items-center justify-center rounded-full border border-indigo-400 bg-white text-[10px] font-bold text-indigo-700"
                >
                  {order}
                </span>
              )}
            </button>
          );
        })}
      </div>

      <div>
        <label htmlFor={noteId} className="mb-1 block text-xs font-medium text-indigo-800">
          Custom explanation{' '}
          <span className="font-normal text-indigo-500">
            (optional; goes into the cell and the follow-up email)
          </span>
        </label>
        <textarea
          id={noteId}
          value={note}
          onChange={(e) => setNote(e.target.value)}
          rows={2}
          maxLength={1000}
          placeholder="e.g. owner is Coach Mike, back from a tournament next week"
          className="w-full resize-none rounded border border-indigo-200 px-2 py-1 text-sm focus:border-indigo-400 focus:outline-none"
        />
      </div>

      {selected.length > 0 && (
        <div className="space-y-1 rounded border border-indigo-100 bg-white px-3 py-2 text-xs text-slate-700">
          <p>
            <span className="font-medium">Cell:</span> {preview}
          </p>
          <p>
            <span className="font-medium">Follow-up email:</span>{' '}
            {followUp &&
              (followUp.template === null
                ? followUp.reason
                : `"${followUp.template}" template, 48 hours after the call (picked by "${followUp.tag}")`)}
          </p>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-3">
        <SaveIndicator
          state={saveState}
          callOver={callOver}
          hasStatuses={selected.length > 0}
          noTarget={noTarget}
          rowIndex={pushed?.rowIndex ?? null}
        />
        {saveState === 'failed' && (
          <button
            type="button"
            onClick={() => saver.retry()}
            className="min-h-9 rounded border border-rose-300 bg-white px-3 text-sm font-semibold text-rose-700 hover:bg-rose-50"
          >
            Try again
          </button>
        )}
        {hasWork && (
          <button
            type="button"
            onClick={() => {
              setSelected([]);
              setNote('');
            }}
            className="text-xs text-indigo-500 hover:text-indigo-700"
          >
            Clear
          </button>
        )}
      </div>

      {saveError && saveState === 'failed' && (
        <p
          role="alert"
          className="rounded border border-rose-200 bg-rose-50 px-2 py-1 text-xs text-rose-700"
        >
          {saveError}
        </p>
      )}

      {pushed && (
        <div
          role="status"
          className="space-y-1 rounded border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-900"
        >
          <p className="font-medium">
            Row {pushed.rowIndex} of {pushed.sheetTitle} updated:
          </p>
          <p className="font-mono">{pushed.cellValue}</p>
          {(pushed.personalisation?.length ?? 0) > 0 && (
            <div>
              <p className="font-medium">Personalised from their site:</p>
              <ul className="list-disc pl-4">
                {(pushed.personalisation ?? []).map((sentence) => (
                  <li key={sentence}>{sentence}</li>
                ))}
              </ul>
            </div>
          )}
          {pushed.personalisationNote && (
            <p className="text-emerald-800">{pushed.personalisationNote}</p>
          )}
          <p>
            Time zone {pushed.timeZone}
            {pushed.timeZoneSource === 'guess' && (
              <span className="text-amber-700">
                {' '}
                (guessed from the state; add a ZIP to the address to be sure)
              </span>
            )}
          </p>
          <p>
            {pushed.emailStatus === 'PENDING' && pushed.emailDueAt
              ? `Follow-up email to ${pushed.emailTo} scheduled for ${new Date(pushed.emailDueAt).toLocaleString()}.`
              : pushed.emailNote}
          </p>
          {pushed.duplicateRows.length > 0 && (
            <p className="text-amber-700">
              This number is also on row{pushed.duplicateRows.length > 1 ? 's' : ''}{' '}
              {pushed.duplicateRows.join(', ')}; only row {pushed.rowIndex} was updated.
            </p>
          )}
        </div>
      )}
    </section>
  );
}

/** What happened to the last save, in as few words as possible. */
function SaveIndicator({
  state,
  callOver,
  hasStatuses,
  noTarget,
  rowIndex,
}: {
  state: SaveState;
  callOver: boolean;
  hasStatuses: boolean;
  noTarget: boolean;
  rowIndex: number | null;
}) {
  if (state === 'failed') {
    return <span className="text-xs font-medium text-rose-700">Not written to the sheet.</span>;
  }
  if (state === 'saving') {
    return <span className="text-xs font-medium text-indigo-700">Writing to the sheet…</span>;
  }
  if (noTarget) return <span className="text-xs text-amber-800">No sheet selected.</span>;
  if (!hasStatuses) {
    return (
      <span className="text-xs text-indigo-500">
        {callOver ? 'Tap a status to write it now.' : 'Statuses are written when the call ends.'}
      </span>
    );
  }
  if (!callOver) {
    return <span className="text-xs text-indigo-500">Written as soon as the call ends.</span>;
  }
  return (
    <span role="status" className="text-xs font-medium text-emerald-700">
      Written{rowIndex !== null ? ` to row ${rowIndex}` : ''} — tap another status to overwrite.
    </span>
  );
}
