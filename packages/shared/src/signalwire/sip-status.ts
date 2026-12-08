import type { SignalwireOutcomeCategory, SignalwireOutcomeDto } from './types';

/**
 * Turns SIP response codes and FreeSWITCH hangup causes into plain language.
 *
 * Raw codes stay in the call row and in owner diagnostics; this module only decides what
 * an operator is told. It never claims more than the code says: a 503 is "the carrier
 * could not take the call", not "SignalWire is down".
 *
 * Our own refusals are told apart from the carrier's by the reason phrase. The SignalWire
 * dialplan answers an unauthorized call with `403 SignalWire Call Not Authorized` and a
 * policy refusal with `403 SignalWire Destination Refused`; a carrier 403 has neither.
 */

/** Reason phrases the SignalWire dialplan uses for its own refusals. */
export const SIGNALWIRE_REFUSAL_PHRASES = {
  notAuthorized: 'SignalWire Call Not Authorized',
  destinationRefused: 'SignalWire Destination Refused',
} as const;

const OUTCOMES: Record<SignalwireOutcomeCategory, { title: string; detail: string }> = {
  completed: { title: 'Call ended', detail: 'The call connected and ended normally.' },
  invalid_destination: {
    title: 'Number not reachable',
    detail:
      'The carrier reports that this number does not exist or cannot be reached. Check the number.',
  },
  busy: { title: 'Busy', detail: 'The line was busy.' },
  rejected: { title: 'Call declined', detail: 'The person or their carrier declined the call.' },
  no_answer: { title: 'No answer', detail: 'Nobody answered before the call timed out.' },
  canceled: { title: 'Call canceled', detail: 'The call was canceled before it was answered.' },
  carrier_unavailable: {
    title: 'Carrier could not take the call',
    detail:
      'The SignalWire carrier leg was unavailable or returned a server error. Try again in a moment.',
  },
  account_restriction: {
    title: 'Blocked by the carrier account',
    detail:
      'SignalWire refused the call. Common causes: the space is in trial mode, the account has no balance, or the destination is not enabled.',
  },
  caller_id_rejected: {
    title: 'Caller ID refused',
    detail:
      'The carrier did not accept the caller ID. It must be a number purchased or verified in the SignalWire space.',
  },
  auth_failure: {
    title: 'Authentication failed',
    detail:
      'The call server or the carrier rejected the credentials. Reconnect the device; an operator may need to check the gateway.',
  },
  policy_refused: {
    title: 'Not authorized',
    detail:
      'This platform did not authorize the call (no valid call intent, or a refused destination).',
  },
  media_failure: {
    title: 'Audio could not be set up',
    detail: 'The two sides could not agree on audio (codec, encryption or network path).',
  },
  network_failure: {
    title: 'Network problem',
    detail: 'The call timed out on the network. Check the connection and try again.',
  },
  unknown: {
    title: 'Call failed',
    detail: 'The call failed for a reason the carrier did not explain.',
  },
};

export function signalwireOutcome(category: SignalwireOutcomeCategory): SignalwireOutcomeDto {
  return { category, ...OUTCOMES[category] };
}

export function categorizeSignalwireSip(input: {
  sipCode?: number | null;
  reasonPhrase?: string | null;
  hangupCause?: string | null;
  answered?: boolean;
}): SignalwireOutcomeCategory {
  const code = input.sipCode ?? null;
  const phrase = (input.reasonPhrase ?? '').toLowerCase();
  const cause = (input.hangupCause ?? '').toUpperCase();

  if (phrase.includes(SIGNALWIRE_REFUSAL_PHRASES.notAuthorized.toLowerCase()))
    return 'policy_refused';
  if (phrase.includes(SIGNALWIRE_REFUSAL_PHRASES.destinationRefused.toLowerCase()))
    return 'policy_refused';

  if (cause === 'MEDIA_TIMEOUT') return 'media_failure';
  if (input.answered && (cause === 'NORMAL_CLEARING' || code === 200 || code === null))
    return 'completed';

  if (code !== null && code > 0) {
    switch (code) {
      case 200:
        return 'completed';
      case 400:
      case 484:
      case 404:
      case 604:
        return code === 400 ? 'unknown' : 'invalid_destination';
      case 401:
      case 407:
        return 'auth_failure';
      case 402:
        return 'account_restriction';
      case 403:
        if (/caller|from|send.?as|identity|ani/.test(phrase)) return 'caller_id_rejected';
        return 'account_restriction';
      case 408:
        return 'network_failure';
      case 410:
      case 485:
        return 'invalid_destination';
      case 480:
        return 'no_answer';
      case 486:
      case 600:
        return 'busy';
      case 487:
        return 'canceled';
      case 488:
      case 606:
        return 'media_failure';
      case 603:
        return 'rejected';
      case 500:
      case 502:
      case 503:
      case 504:
        return 'carrier_unavailable';
      default:
        if (code >= 500 && code < 600) return 'carrier_unavailable';
        if (code >= 600) return 'rejected';
    }
  }

  switch (cause) {
    case 'NORMAL_CLEARING':
      return 'completed';
    case 'USER_BUSY':
      return 'busy';
    case 'NO_ANSWER':
    case 'NO_USER_RESPONSE':
      return 'no_answer';
    case 'ORIGINATOR_CANCEL':
      return 'canceled';
    case 'CALL_REJECTED':
      return 'rejected';
    case 'UNALLOCATED_NUMBER':
    case 'INVALID_NUMBER_FORMAT':
    case 'NO_ROUTE_DESTINATION':
      return 'invalid_destination';
    case 'INCOMPATIBLE_DESTINATION':
    case 'BEARERCAPABILITY_NOTAVAIL':
      return 'media_failure';
    case 'RECOVERY_ON_TIMER_EXPIRE':
      return 'network_failure';
    case 'NORMAL_TEMPORARY_FAILURE':
    case 'NETWORK_OUT_OF_ORDER':
    case 'DESTINATION_OUT_OF_ORDER':
    case 'SWITCH_CONGESTION':
    case 'GATEWAY_DOWN':
      return 'carrier_unavailable';
    default:
      return 'unknown';
  }
}

export function describeSignalwireOutcome(input: {
  sipCode?: number | null;
  reasonPhrase?: string | null;
  hangupCause?: string | null;
  answered?: boolean;
}): SignalwireOutcomeDto {
  return signalwireOutcome(categorizeSignalwireSip(input));
}
