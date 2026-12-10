import type { SignalwireCheckState } from '@pstn-twilio/shared';
import type { ReactNode } from 'react';

/** Small presentational pieces of the SignalWire pages, in the Twilio console's styles. */

export function SwCard({
  title,
  children,
  actions,
}: {
  title?: string;
  children: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <section className="rounded border border-slate-200 bg-white p-4">
      {(title || actions) && (
        <div className="mb-3 flex items-center gap-3">
          {title && <h2 className="text-sm font-semibold text-slate-700">{title}</h2>}
          {actions && <div className="ml-auto flex gap-2">{actions}</div>}
        </div>
      )}
      {children}
    </section>
  );
}

export function SwPageHeader({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <header className="mb-4">
      <h1 className="text-2xl font-semibold">{title}</h1>
      {children && <p className="mt-1 text-sm text-slate-600">{children}</p>}
    </header>
  );
}

export function SwError({ children }: { children: ReactNode }) {
  return (
    <p role="alert" className="rounded border border-rose-200 bg-rose-50 p-3 text-sm text-rose-800">
      {children}
    </p>
  );
}

export function SwEmpty({ children }: { children: ReactNode }) {
  return (
    <p className="rounded border border-dashed border-slate-300 bg-white px-4 py-8 text-center text-sm text-slate-500">
      {children}
    </p>
  );
}

const STATE_STYLE: Record<SignalwireCheckState, { dot: string; label: string }> = {
  pass: { dot: 'bg-emerald-500', label: 'Passed' },
  warn: { dot: 'bg-amber-500', label: 'Not proven' },
  fail: { dot: 'bg-rose-500', label: 'Failed' },
  unknown: { dot: 'bg-slate-300', label: 'Unknown' },
  not_configured: { dot: 'bg-slate-300', label: 'Not configured' },
};

/** Green only for `pass`: configuration alone is never rendered as healthy. */
export function SwCheckBadge({ state }: { state: SignalwireCheckState }) {
  const style = STATE_STYLE[state] ?? STATE_STYLE.unknown;
  return (
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap text-xs font-medium text-slate-700">
      <span className={`h-2 w-2 rounded-full ${style.dot}`} aria-hidden />
      {style.label}
    </span>
  );
}

export function SwButton({
  children,
  onClick,
  disabled,
  tone = 'default',
  type = 'button',
  title,
}: {
  children: ReactNode;
  onClick?: () => void;
  disabled?: boolean;
  tone?: 'default' | 'primary' | 'danger';
  type?: 'button' | 'submit';
  title?: string;
}) {
  const tones = {
    default: 'border border-slate-300 bg-white text-slate-700 hover:bg-slate-50',
    primary: 'bg-slate-900 text-white hover:bg-slate-700',
    danger: 'bg-rose-600 text-white hover:bg-rose-700',
  };
  return (
    <button
      type={type}
      onClick={onClick}
      disabled={disabled}
      title={title}
      className={`rounded px-3 py-1.5 text-sm font-medium disabled:cursor-not-allowed disabled:opacity-60 ${tones[tone]}`}
    >
      {children}
    </button>
  );
}

export function formatSwNumber(e164: string | null | undefined): string {
  if (!e164) return '—';
  const match = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(e164);
  return match ? `(${match[1]}) ${match[2]}-${match[3]}` : e164;
}

export function formatSwDuration(seconds: number | null | undefined): string {
  if (seconds == null) return '—';
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}
