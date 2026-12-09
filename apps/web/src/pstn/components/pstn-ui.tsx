import type { PstnCheck, PstnHealthDto, PstnProvider } from '@pstn-twilio/shared';
import type { ReactNode } from 'react';

/**
 * The small set of presentational primitives the two carrier portals share.
 *
 * They are deliberately the same shapes the rest of this application uses — a white
 * card with a `slate-200` border, `text-2xl font-semibold` page headings, an
 * emerald/rose/amber status vocabulary — so the new portals read as part of the
 * product rather than as a demo. No component library is introduced: the codebase
 * has none, and adding one for two pages would be a bigger change than the feature.
 */

export function PstnCard({
  title,
  actions,
  children,
}: {
  title?: string;
  actions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="rounded border border-slate-200 bg-white p-4">
      {(title || actions) && (
        <div className="mb-3 flex flex-wrap items-center gap-2">
          {title && <h2 className="text-sm font-semibold text-slate-900">{title}</h2>}
          {actions && <div className="ml-auto flex flex-wrap items-center gap-2">{actions}</div>}
        </div>
      )}
      {children}
    </section>
  );
}

export function PstnPageHeader({
  title,
  provider,
  subtitle,
  actions,
}: {
  title: string;
  provider: PstnProvider;
  subtitle?: string;
  actions?: ReactNode;
}) {
  return (
    <header className="flex flex-wrap items-end justify-between gap-3">
      <div>
        <h1 className="text-2xl font-semibold">{title}</h1>
        <p className="mt-1 text-sm text-slate-600">
          <span className="font-medium text-slate-700">{providerLabel(provider)}</span>
          {subtitle ? ` · ${subtitle}` : null}
        </p>
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </header>
  );
}

export function providerLabel(provider: PstnProvider): string {
  return provider === 'VOIPMS' ? 'VoIP.ms' : 'Telnyx';
}

export function PstnError({ children }: { children: ReactNode }) {
  return (
    <p role="alert" className="rounded border border-rose-200 bg-rose-50 p-3 text-sm text-rose-800">
      {children}
    </p>
  );
}

export function PstnNotice({ children }: { children: ReactNode }) {
  return (
    <p
      role="status"
      className="rounded border border-slate-200 bg-slate-50 p-3 text-sm text-slate-700"
    >
      {children}
    </p>
  );
}

export function PstnEmpty({ children }: { children: ReactNode }) {
  return (
    <p className="rounded border border-dashed border-slate-300 px-4 py-6 text-center text-sm text-slate-500">
      {children}
    </p>
  );
}

export function PstnButton({
  tone = 'secondary',
  ...props
}: React.ButtonHTMLAttributes<HTMLButtonElement> & {
  tone?: 'primary' | 'danger' | 'success' | 'secondary';
}) {
  const toneClass =
    tone === 'primary'
      ? 'bg-slate-900 text-white hover:bg-slate-800'
      : tone === 'danger'
        ? 'bg-rose-600 text-white hover:bg-rose-700'
        : tone === 'success'
          ? 'bg-emerald-600 text-white hover:bg-emerald-700'
          : 'border border-slate-300 bg-white text-slate-700 hover:bg-slate-50';
  return (
    <button
      {...props}
      className={`rounded px-3 py-1.5 text-sm font-medium disabled:cursor-not-allowed disabled:opacity-60 ${toneClass} ${props.className ?? ''}`}
    />
  );
}

type Tone = 'ok' | 'warn' | 'bad' | 'neutral';

const TONE_CLASS: Record<Tone, string> = {
  ok: 'bg-emerald-100 text-emerald-800',
  warn: 'bg-amber-100 text-amber-800',
  bad: 'bg-rose-100 text-rose-800',
  neutral: 'bg-slate-100 text-slate-700',
};

export function PstnBadge({ tone, children }: { tone: Tone; children: ReactNode }) {
  return (
    <span className={`rounded px-1.5 py-0.5 text-[11px] font-medium uppercase ${TONE_CLASS[tone]}`}>
      {children}
    </span>
  );
}

export function checkTone(state: PstnCheck['state']): Tone {
  switch (state) {
    case 'ok':
      return 'ok';
    case 'not_configured':
    case 'messaging_unsupported':
    case 'disabled':
      return 'warn';
    case 'unknown':
    case 'no_numbers':
      return 'neutral';
    default:
      return 'bad';
  }
}

export function PstnHealthSummary({ health }: { health: PstnHealthDto | null }) {
  if (!health) {
    return <PstnNotice>Health has not been read yet.</PstnNotice>;
  }
  const blocking = health.checks.filter((check) => checkTone(check.state) === 'bad');
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <PstnBadge tone={health.healthy ? 'ok' : blocking.length > 0 ? 'bad' : 'warn'}>
          {health.healthy ? 'ready' : 'not ready'}
        </PstnBadge>
        <span className="text-sm text-slate-700">{health.summary}</span>
      </div>
      <ul className="divide-y divide-slate-100">
        {health.checks.map((check) => (
          <li key={check.name} className="flex flex-wrap items-start gap-2 py-1.5">
            <PstnBadge tone={checkTone(check.state)}>{check.state.replace(/_/g, ' ')}</PstnBadge>
            <span className="text-sm font-medium text-slate-800">{check.name}</span>
            <span className="w-full text-xs text-slate-600 sm:w-auto sm:flex-1">
              {check.detail}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function formatE164(e164: string | null | undefined): string {
  if (!e164) return '—';
  const digits = e164.replace(/[^\d]/g, '');
  if (/^1\d{10}$/.test(digits)) {
    return `+1 (${digits.slice(1, 4)}) ${digits.slice(4, 7)}-${digits.slice(7)}`;
  }
  return `+${digits}`;
}

export function formatDuration(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined) return '—';
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return `${minutes}:${String(rest).padStart(2, '0')}`;
}

export function formatWhen(iso: string | null | undefined): string {
  if (!iso) return '—';
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString();
}
