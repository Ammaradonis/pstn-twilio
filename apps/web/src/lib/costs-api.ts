import type { CostLiveDto, CostSoftphone, MathHouseDto } from '@pstn-twilio/shared';

import { PSTN_API_BASE } from '../pstn/lib/pstn-api';

import { request } from './api-client';

/**
 * Costs for every softphone come from one place: the carrier-portal API
 * (pstn-api.bestsoftphone.site), the deployment that holds every carrier's
 * billing key. The same login works there.
 */
export const costsApi = {
  live: (softphone: CostSoftphone, to?: string | null, from?: string | null) =>
    request<CostLiveDto>(`/costs/${softphone}/live`, {
      baseUrl: PSTN_API_BASE,
      query: { ...(to ? { to } : {}), ...(from ? { from } : {}) },
      timeoutMs: 20_000,
    }),
  mathHouse: (softphone: CostSoftphone, refresh = false) =>
    request<MathHouseDto>(`/costs/${softphone}/math-house`, {
      baseUrl: PSTN_API_BASE,
      query: refresh ? { refresh: '1' } : undefined,
      timeoutMs: 60_000,
    }),
};

const SYMBOL: Record<string, string> = { USD: '$', EUR: '€', GBP: '£' };

/** "$19.75955", "€14.196", "$1.20": every digit the carrier billed, at least cents. */
export function formatMoney(amount: number, currency: string): string {
  const sign = amount < 0 ? '-' : '';
  const fixed = Math.abs(Math.round(amount * 1e6) / 1e6)
    .toFixed(6)
    .replace(/0+$/, '');
  const [whole, frac = ''] = fixed.split('.');
  const digits = `${Number(whole).toLocaleString('en-US')}.${frac.padEnd(2, '0')}`;
  const symbol = SYMBOL[currency];
  return symbol ? `${sign}${symbol}${digits}` : `${sign}${digits} ${currency}`;
}

/** "17:52:41.208": a time to the millisecond, in the browser's zone. */
export function formatClockMs(iso: string | number | Date): string {
  const d = new Date(iso);
  const pad = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}

/** What a call costs after `seconds`, billed in steps of `incrementSec`. */
export function billedMinutes(seconds: number, incrementSec: number): number {
  if (seconds <= 0) return 0;
  const step = Math.max(1, incrementSec);
  return (Math.ceil(seconds / step) * step) / 60;
}
