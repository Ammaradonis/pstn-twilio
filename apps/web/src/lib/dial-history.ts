import type { CallStatus, LastDialDto, OutboundCallAnalyticsDto } from '@pstn-twilio/shared';

/**
 * Where a Dial page gets its "Outbound performance" card, its Recall number and its
 * "dialled before" warning. Twilio lines read them from the Twilio API; the other lines
 * (BulkVS, SignalWire, VoIP.ms, Telnyx) compute the same numbers in the browser from their
 * own recent call list, with the server's rules (calls.service.ts `outboundAnalytics`).
 */
export interface DialHistorySource {
  /** React Query key prefix, unique per line. */
  key: readonly unknown[];
  /** Shown next to the card's title, e.g. "Last 30 days". */
  windowLabel: (analytics: OutboundCallAnalyticsDto) => string;
  analytics: () => Promise<OutboundCallAnalyticsDto>;
  lastDialed: () => Promise<LastDialDto | null>;
  lastDial: (destinationE164: string) => Promise<LastDialDto | null>;
}

/** One outbound call, in the shape every provider's call list can produce. */
export interface DialHistoryCall {
  id: string;
  destinationE164: string | null;
  createdAt: string;
  startedAt: string | null;
  answeredAt: string | null;
  durationSeconds: number | null;
  /** Mapped onto the Twilio statuses, so the card reads the same everywhere. */
  status: CallStatus;
}

const ALL_STATUSES: CallStatus[] = [
  'INITIATED',
  'RINGING',
  'IN_PROGRESS',
  'COMPLETED',
  'BUSY',
  'FAILED',
  'NO_ANSWER',
  'CANCELED',
];

/** Maps BulkVS / SignalWire / VoIP.ms / Telnyx statuses onto the Twilio ones. */
export function toDialStatus(status: string): CallStatus {
  switch (status) {
    case 'COMPLETED':
      return 'COMPLETED';
    case 'BUSY':
      return 'BUSY';
    case 'NO_ANSWER':
      return 'NO_ANSWER';
    case 'CANCELED':
      return 'CANCELED';
    case 'FAILED':
    case 'REJECTED':
      return 'FAILED';
    case 'RINGING':
    case 'EARLY_MEDIA':
      return 'RINGING';
    case 'ANSWERED':
    case 'HELD':
    case 'IN_PROGRESS':
    case 'ON_HOLD':
      return 'IN_PROGRESS';
    default:
      return 'INITIATED';
  }
}

export function summarizeOutboundCalls(
  calls: DialHistoryCall[],
  windowDays = 30,
  now = Date.now(),
): OutboundCallAnalyticsDto {
  const since = now - windowDays * 24 * 60 * 60 * 1000;
  const inWindow = calls.filter((call) => new Date(call.createdAt).getTime() >= since);
  const statusCounts = Object.fromEntries(ALL_STATUSES.map((s) => [s, 0])) as Record<
    CallStatus,
    number
  >;
  for (const call of inWindow) statusCounts[call.status] += 1;
  const answeredCalls = inWindow.filter((call) => call.answeredAt !== null).length;
  const durations = inWindow
    .map((call) => call.durationSeconds)
    .filter((value): value is number => typeof value === 'number');
  const average = durations.length
    ? durations.reduce((sum, value) => sum + value, 0) / durations.length
    : null;
  const totalCalls = inWindow.length;
  return {
    windowDays,
    since: new Date(since).toISOString(),
    generatedAt: new Date(now).toISOString(),
    totalCalls,
    answeredCalls,
    answerRatePercent:
      totalCalls === 0 ? null : Math.round((answeredCalls / totalCalls) * 1000) / 10,
    averageDurationSeconds: average === null ? null : Math.round(average * 10) / 10,
    unsuccessfulCalls:
      statusCounts.BUSY + statusCounts.FAILED + statusCounts.NO_ANSWER + statusCounts.CANCELED,
    statusCounts,
  };
}

function toLastDial(call: DialHistoryCall | undefined): LastDialDto | null {
  if (!call?.destinationE164) return null;
  return {
    callId: call.id,
    destinationNumber: call.destinationE164,
    lastDialedAt: call.startedAt ?? call.createdAt,
  };
}

/**
 * A history source from a provider's recent outbound calls (newest first, one page).
 * The page holds at most `pageSize` calls; when it is full the card says so instead of
 * claiming a full 30 days it never saw.
 */
export function historyFromCalls(
  key: readonly unknown[],
  fetchOutbound: () => Promise<DialHistoryCall[]>,
  pageSize = 100,
): DialHistorySource {
  let last: DialHistoryCall[] = [];
  const load = async () => {
    last = await fetchOutbound();
    return last;
  };
  return {
    key,
    windowLabel: (analytics) =>
      last.length >= pageSize && analytics.totalCalls >= pageSize
        ? `Last ${pageSize} calls`
        : 'Last 30 days',
    analytics: async () => summarizeOutboundCalls(await load()),
    lastDialed: async () => toLastDial((await load()).find((call) => call.destinationE164)),
    lastDial: async (destination) =>
      toLastDial((await load()).find((call) => call.destinationE164 === destination)),
  };
}
