import type { CostLineDto, CostMoneyDto } from '@pstn-twilio/shared';

/**
 * Money helpers. Carriers bill in fractions of a cent ($0.00415), so amounts are
 * kept as numbers and only rounded to 6 decimals against float noise; the page
 * decides how many digits to show.
 */

const SYMBOL: Record<string, string> = { USD: '$', EUR: '€', GBP: '£' };

/** Rounds float noise away (0.1 + 0.2), keeping sub-cent precision. */
export function exact(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}

/** "$0.0083", "€42.588", "$110.44": every significant digit, no trailing zeros past cents. */
export function money(amount: number, currency: string): string {
  const sign = amount < 0 ? '-' : '';
  const abs = Math.abs(exact(amount));
  let digits = abs.toFixed(6).replace(/0+$/, '');
  const [whole, frac = ''] = digits.split('.');
  digits = `${whole}.${frac.padEnd(2, '0')}`;
  const symbol = SYMBOL[currency];
  return symbol ? `${sign}${symbol}${digits}` : `${sign}${digits} ${currency}`;
}

/** "6,871" / "82.11": a quantity as a person writes it. */
export function qty(n: number): string {
  return Number.isInteger(n)
    ? n.toLocaleString('en-US')
    : exact(n).toLocaleString('en-US', { maximumFractionDigits: 4 });
}

/**
 * A line whose math is "quantity × unit price = amount". The unit price is the
 * carrier's own when it gave one; otherwise amount ÷ quantity, called an average.
 */
export function line(input: {
  label: string;
  quantity: number | null;
  unit: string | null;
  amount: number;
  currency: string;
  unitPrice?: number | null;
  note?: string;
}): CostLineDto {
  const amount = exact(input.amount);
  const { quantity, unit, currency } = input;
  let unitPrice = input.unitPrice ?? null;
  let averaged = false;
  if (unitPrice === null && quantity) {
    unitPrice = exact(amount / quantity);
    averaged = true;
  }
  const shownUnit = unit && quantity === 1 ? singular(unit) : unit;
  const math =
    quantity !== null && unitPrice !== null
      ? `${qty(quantity)} ${shownUnit ?? ''} × ${money(unitPrice, currency)}${unit ? `/${singular(unit)}` : ''}${
          averaged ? ' (average)' : ''
        } = ${money(amount, currency)}`.replace(/\s+/g, ' ')
      : money(amount, currency);
  return {
    label: input.label,
    quantity,
    unit,
    unitPrice,
    amount,
    currency,
    math,
    ...(input.note ? { note: input.note } : {}),
  };
}

function singular(unit: string): string {
  return unit.replace(/(?<=[a-z])s$/, '');
}

/** "1 call", "3 calls". */
export function plural(n: number, word: string): string {
  return `${qty(n)} ${n === 1 ? word : `${word}s`}`;
}

/** Adds amounts up per currency, in first-seen order. */
export function totals(items: { amount: number; currency: string }[]): CostMoneyDto[] {
  const sums = new Map<string, number>();
  for (const item of items) sums.set(item.currency, (sums.get(item.currency) ?? 0) + item.amount);
  return [...sums].map(([currency, amount]) => ({ currency, amount: exact(amount) }));
}

/** A carrier's price string ("-0.00830", "0.05", null) as a positive cost. */
export function cost(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? exact(Math.abs(n)) : null;
}

/**
 * The billing step a carrier used for one call, from what it billed: 60 when it
 * rounded up to whole minutes, 6 for six-second steps, else 1 (per second).
 */
export function inferIncrement(durationSec: number, billedSec: number): number {
  if (billedSec <= 0 || billedSec < durationSec) return 1;
  if (billedSec % 60 === 0 && (durationSec % 60 !== 0 || billedSec > durationSec)) return 60;
  if (billedSec % 6 === 0 && billedSec !== durationSec) return 6;
  return 1;
}
