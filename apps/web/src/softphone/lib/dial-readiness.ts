import type { SoftphoneCallState } from '@pstn-twilio/shared';

import type { SoftphoneRuntimeState } from '../hooks/use-softphone-device';

/**
 * What the Dial page says about the device, and why Call is or is not allowed.
 *
 * Pure functions of the runtime state, so the rules are tested once and every
 * status on screen comes from the SIP stack's own events. Nothing here turns
 * green because a server or a port is up: "Registered" needs a REGISTER that the
 * call server accepted on this tab.
 */

export type StatusTone = 'ok' | 'pending' | 'bad' | 'neutral';

export interface StatusItem {
  id: 'device' | 'registration' | 'socket' | 'microphone' | 'output' | 'call';
  label: string;
  value: string;
  tone: StatusTone;
  detail: string | null;
}

const LIVE_CALL_STATES: SoftphoneCallState[] = [
  'preparing',
  'calling',
  'ringing',
  'connecting',
  'answered',
  'held',
  'reconnecting',
  'ending',
];

export function isCallInProgress(call: SoftphoneCallState): boolean {
  return LIVE_CALL_STATES.includes(call);
}

export function callStateLabel(call: SoftphoneCallState): string {
  switch (call) {
    case 'none':
      return 'Idle';
    case 'preparing':
      return 'Authorizing';
    case 'calling':
      return 'Calling';
    case 'ringing':
      return 'Ringing';
    case 'connecting':
      return 'Connecting';
    case 'answered':
      return 'Connected';
    case 'held':
      return 'On hold';
    case 'reconnecting':
      return 'Reconnecting';
    case 'ending':
      return 'Ending';
    case 'completed':
      return 'Ended';
    case 'failed':
      return 'Failed';
    case 'busy':
      return 'Busy';
    case 'no-answer':
      return 'No answer';
    case 'canceled':
      return 'Cancelled';
    case 'declined':
      return 'Declined';
    default:
      return 'Idle';
  }
}

function deviceItem(s: SoftphoneRuntimeState): StatusItem {
  const base = { id: 'device' as const, label: 'SIP device' };
  // Connected means this tab's SIP stack has a live connection to the call
  // server, not merely that the stack was started.
  if (s.deviceStarted && s.online && s.socketState === 'connected') {
    return { ...base, value: 'Connected', tone: 'ok', detail: 'This browser tab' };
  }
  if (s.deviceStarted) {
    const recovering = s.online && !s.manualReconnectRequired;
    return {
      ...base,
      value: 'Disconnected',
      tone: recovering ? 'pending' : 'bad',
      detail: recovering ? 'Retrying the call server' : 'No call server connection',
    };
  }
  if (s.starting) return { ...base, value: 'Starting', tone: 'pending', detail: null };
  return {
    ...base,
    value: 'Disconnected',
    tone: s.initialized ? 'bad' : 'neutral',
    detail: s.initialized ? 'Not started' : null,
  };
}

function registrationItem(s: SoftphoneRuntimeState): StatusItem {
  const base = { id: 'registration' as const, label: 'Registration' };
  switch (s.registrationState) {
    case 'registered':
      return {
        ...base,
        value: 'Registered',
        tone: 'ok',
        detail: 'Ready for calls',
      };
    case 'registering':
      return { ...base, value: 'Registering', tone: 'pending', detail: null };
    case 'failed':
      return {
        ...base,
        value: 'Failed',
        tone: 'bad',
        detail: s.linkState === 'auth-failed' ? 'The credential was refused.' : s.linkDetail,
      };
    default:
      return {
        ...base,
        value: 'Unregistered',
        tone: s.deviceStarted ? 'bad' : 'neutral',
        detail: null,
      };
  }
}

function socketItem(s: SoftphoneRuntimeState): StatusItem {
  const base = { id: 'socket' as const, label: 'WebSocket' };
  if (!s.online)
    return { ...base, value: 'Disconnected', tone: 'bad', detail: 'This browser is offline.' };
  switch (s.socketState) {
    case 'connected':
      return { ...base, value: 'Connected', tone: 'ok', detail: 'Secure (WSS)' };
    case 'connecting':
      return { ...base, value: 'Connecting', tone: 'pending', detail: null };
    case 'disconnected':
      return s.deviceStarted && !s.manualReconnectRequired
        ? { ...base, value: 'Reconnecting', tone: 'pending', detail: s.linkDetail }
        : { ...base, value: 'Disconnected', tone: 'bad', detail: s.linkDetail };
    default:
      return {
        ...base,
        value: 'Disconnected',
        tone: s.initialized ? 'bad' : 'neutral',
        detail: null,
      };
  }
}

function microphoneItem(s: SoftphoneRuntimeState): StatusItem {
  const base = { id: 'microphone' as const, label: 'Microphone' };
  switch (s.micPermission) {
    case 'granted': {
      const chosen = s.audioInputs.find((device) => device.id === s.selectedInputId);
      return { ...base, value: 'Available', tone: 'ok', detail: chosen?.label ?? 'System default' };
    }
    case 'denied':
      return { ...base, value: 'Blocked', tone: 'bad', detail: s.micError };
    case 'unavailable':
      return { ...base, value: 'Unavailable', tone: 'bad', detail: s.micError };
    default:
      return { ...base, value: 'Permission required', tone: 'pending', detail: null };
  }
}

function outputItem(s: SoftphoneRuntimeState): StatusItem {
  const base = { id: 'output' as const, label: 'Audio output' };
  if (typeof HTMLAudioElement === 'undefined') {
    return {
      ...base,
      value: 'Unavailable',
      tone: 'bad',
      detail: 'This browser cannot play call audio.',
    };
  }
  if (!s.outputSelectable) {
    return {
      ...base,
      value: 'Available',
      tone: 'ok',
      detail: 'System default (this browser cannot choose a speaker)',
    };
  }
  const chosen = s.audioOutputs.find((device) => device.id === s.selectedOutputId);
  return { ...base, value: 'Available', tone: 'ok', detail: chosen?.label ?? 'System default' };
}

function callItem(s: SoftphoneRuntimeState): StatusItem {
  const state = s.call.state;
  const tone: StatusTone =
    state === 'answered'
      ? 'ok'
      : state === 'none'
        ? 'neutral'
        : isCallInProgress(state)
          ? 'pending'
          : state === 'completed' || state === 'canceled'
            ? 'neutral'
            : 'bad';
  return { id: 'call', label: 'Call', value: callStateLabel(state), tone, detail: null };
}

export function statusItems(s: SoftphoneRuntimeState): StatusItem[] {
  return [
    deviceItem(s),
    registrationItem(s),
    socketItem(s),
    microphoneItem(s),
    outputItem(s),
    callItem(s),
  ];
}

/**
 * Every reason Call is unavailable right now, most fundamental first. Empty
 * means the button is live. The destination's own verdict is shown next to the
 * number field, so it is only a reason here when nothing else is wrong.
 */
export function callBlockers(
  s: SoftphoneRuntimeState,
  input: { hasCallerId: boolean; destinationAllowed: boolean; destinationEntered: boolean },
): string[] {
  const reasons: string[] = [];
  if (s.problem && !s.bootstrap) reasons.push(s.problem.message);
  else if (s.bootstrap && !s.bootstrap.ready)
    reasons.push('The softphone is not fully set up on the server yet.');
  if (!s.online) reasons.push('This browser is offline.');
  if (s.micPermission === 'denied' || s.micPermission === 'unavailable')
    reasons.push(s.micError ?? 'No microphone is available.');
  if (s.bootstrap?.ready && (s.registrationState !== 'registered' || s.linkState !== 'registered'))
    reasons.push('This device is not registered with the call server.');
  if (s.bootstrap && !input.hasCallerId)
    reasons.push('No outbound number is available on this account.');
  if (isCallInProgress(s.call.state)) reasons.push('A call is already in progress.');
  if (reasons.length === 0 && !input.destinationAllowed) {
    reasons.push(
      input.destinationEntered ? 'Enter a valid US or Canada number.' : 'Enter a number to call.',
    );
  }
  return reasons;
}
