import type {
  CostChargeBundleDto,
  CostLineDto,
  CostRateDto,
  CostSoftphone,
  MathHouseDetailDto,
} from '@pstn-twilio/shared';

/** What one carrier charged over a window, as simple math. */
export interface CarrierWindow {
  lines: CostLineDto[];
  details: MathHouseDetailDto[];
  /** Itemised charges the carrier has that `details` doesn't list. */
  detailsOmitted: number;
  /** Per UTC day, in the carrier's currency. */
  days: { day: string; amount: number }[];
  currency: string;
  source: string;
  notes: string[];
}

export interface CarrierBalance {
  amount: number;
  currency: string;
  source: string;
}

/**
 * One carrier's billing, read from its own API. Every method throws a
 * CarrierError with the carrier's own reason when it can't answer.
 */
export interface CarrierCosts {
  readonly softphone: CostSoftphone;
  readonly name: string;
  /** Null when configured; otherwise which setting is missing. */
  missing(): string | null;
  balance(): Promise<CarrierBalance>;
  lastCharge(): Promise<CostChargeBundleDto | null>;
  /** The per-minute rate of a call to `to` from `from`, or the carrier's typical rate. */
  rate(to?: string, from?: string): Promise<CostRateDto | null>;
  window(from: Date, to: Date): Promise<CarrierWindow>;
}

/** "+1 408 555 0100" from "+14085550100" (loose grouping; enough to read). */
export function shortNumber(e164: string | null | undefined): string {
  if (!e164) return 'unknown number';
  const n = e164.replace(/[^\d+]/g, '');
  if (n.startsWith('+1') && n.length === 12)
    return `+1 ${n.slice(2, 5)} ${n.slice(5, 8)} ${n.slice(8)}`;
  return n;
}

export function utcDay(iso: string | Date): string {
  return new Date(iso).toISOString().slice(0, 10);
}

/** Every UTC day from `from` to `to`, inclusive, each with 0. */
export function emptyDays(from: Date, to: Date): Map<string, number> {
  const days = new Map<string, number>();
  for (
    let t = Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate());
    t <= to.getTime();
    t += 86_400_000
  ) {
    days.set(new Date(t).toISOString().slice(0, 10), 0);
  }
  return days;
}

/** The newest item by a date field. */
export function newest<T>(items: T[], at: (item: T) => string | number | Date): T | null {
  let best: T | null = null;
  let bestT = -Infinity;
  for (const item of items) {
    const t = new Date(at(item)).getTime();
    if (Number.isFinite(t) && t > bestT) {
      best = item;
      bestT = t;
    }
  }
  return best;
}

export const DETAILS_LIMIT = 300;

/**
 * Whether two numbers are in the same country, closely enough to reuse a call
 * rate: both North American (+1), or the same first two digits elsewhere (+43, +44).
 */
export function sameCountry(a: string | null | undefined, b: string | null | undefined): boolean {
  const x = (a ?? '').replace(/\D/g, '');
  const y = (b ?? '').replace(/\D/g, '');
  if (!x || !y) return false;
  if (x.startsWith('1') || y.startsWith('1')) return x.startsWith('1') && y.startsWith('1');
  return x.slice(0, 2) === y.slice(0, 2);
}

/**
 * The newest past call to reuse the rate of: one to the same country when a
 * destination is given (never another country's rate), else the newest call.
 */
export function rateSource<T>(
  calls: T[],
  to: string | undefined,
  dest: (c: T) => string,
  at: (c: T) => string,
): T | null {
  if (!to) return newest(calls, at);
  return newest(
    calls.filter((c) => sameCountry(dest(c), to)),
    at,
  );
}
