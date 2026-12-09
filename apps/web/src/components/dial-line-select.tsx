import { formatPhone } from '../lib/format';

export interface DialLineOption {
  id: string;
  e164: string;
  label?: string | null;
}

/**
 * The caller-ID line of a Dial page on a carrier with several numbers. Sits where the
 * Twilio page prints its fixed "Caller ID", in the same type, so the pages match.
 */
export function DialLineSelect({
  lines,
  value,
  onChange,
  disabled,
  emptyText,
}: {
  lines: DialLineOption[];
  value: string | undefined;
  onChange: (id: string) => void;
  disabled?: boolean;
  emptyText: string;
}) {
  if (lines.length === 0) {
    return <p className="mt-2 text-xs text-amber-800">{emptyText}</p>;
  }
  return (
    <label className="mt-2 flex flex-wrap items-center gap-2 text-xs text-slate-500">
      Caller ID:
      <select
        value={value}
        onChange={(event) => onChange(event.target.value)}
        disabled={disabled}
        className="rounded border border-slate-300 bg-white px-1.5 py-0.5 font-mono text-xs text-slate-800 disabled:cursor-not-allowed disabled:opacity-60"
      >
        {lines.map((line) => (
          <option key={line.id} value={line.id}>
            {formatPhone(line.e164)}
            {line.label ? ` · ${line.label}` : ''}
          </option>
        ))}
      </select>
    </label>
  );
}
