/**
 * Costs: what each softphone spends, read from the carriers' own billing APIs.
 *
 * Amounts are plain numbers in the currency's units (dollars, euros), never
 * rounded on the server: the carriers bill in fractions of a cent and the page
 * shows them. Every line carries its own `math` sentence so the page can show
 * how a figure was reached, not only the figure.
 */

/** A softphone of this app, and the carrier its calls go through. */
export type CostSoftphone = 'twilio' | 'bulkvs' | 'signalwire' | 'voipms' | 'telnyx' | 'magenta';

export const COST_SOFTPHONES: readonly CostSoftphone[] = [
  'twilio',
  'bulkvs',
  'signalwire',
  'voipms',
  'telnyx',
  'magenta',
];

export interface CostMoneyDto {
  amount: number;
  /** ISO 4217: USD, EUR. */
  currency: string;
}

export interface CostBalanceDto {
  /** Null when the carrier didn't report one; `error` says why. */
  amount: number | null;
  currency: string;
  /** When this server read it from the carrier, to the millisecond (ISO 8601). */
  fetchedAt: string;
  /** Where it came from, e.g. "Twilio Balance API". */
  source: string;
  error: string | null;
}

export interface CostLineDto {
  label: string;
  quantity: number | null;
  /** "min", "segment", "text", "number", "hour", "month", "call". */
  unit: string | null;
  unitPrice: number | null;
  amount: number;
  currency: string;
  /** The simplest math for this line, e.g. "37 min × $0.014 = $0.518". */
  math: string;
  note?: string;
}

/** Everything one activity cost: a call with all its legs, or a batch of texts. */
export interface CostChargeBundleDto {
  /** When the activity happened (ISO 8601). */
  at: string;
  title: string;
  lines: CostLineDto[];
  total: number;
  currency: string;
  /** Some price isn't posted by the carrier yet; the total will still change. */
  pending: boolean;
  note?: string;
}

/** What a minute of the current call costs, for the ticking estimate. */
export interface CostRateDto {
  perMinute: number;
  currency: string;
  /** The carrier bills in steps of this many seconds (60 = per started minute). */
  incrementSec: number;
  /** Where the rate came from, e.g. "Twilio Pricing API for +1 408 …". */
  source: string;
  /** Charges that run alongside the call, e.g. Twilio's browser (WebRTC) leg. */
  extras: { label: string; perMinute: number; incrementSec: number }[];
}

export interface CostLiveDto {
  softphone: CostSoftphone;
  carrierName: string;
  balance: CostBalanceDto;
  lastCharge: CostChargeBundleDto | null;
  lastChargeError: string | null;
  rate: CostRateDto | null;
  /** For a line with no usage billing at all, e.g. a flat-rate eSIM. */
  flatRate?: string;
}

export interface MathHouseSectionDto {
  title: string;
  /** Where the figures come from. */
  source: string;
  lines: CostLineDto[];
  totals: CostMoneyDto[];
  error: string | null;
}

export interface MathHouseDetailDto {
  at: string;
  label: string;
  quantity: number | null;
  unit: string | null;
  unitPrice: number | null;
  amount: number;
  currency: string;
  math: string;
}

export interface MathHouseDayDto {
  /** YYYY-MM-DD (UTC). */
  day: string;
  totals: CostMoneyDto[];
}

export interface MathHouseDto {
  softphone: CostSoftphone;
  from: string;
  to: string;
  generatedAt: string;
  sections: MathHouseSectionDto[];
  /** Per currency: carriers bill in dollars, the Hetzner servers in euros. */
  totals: CostMoneyDto[];
  days: MathHouseDayDto[];
  details: MathHouseDetailDto[];
  /** Itemised charges left out of `details` to keep the page usable. */
  detailsOmitted: number;
  notes: string[];
}
