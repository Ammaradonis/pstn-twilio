/**
 * Ringback for an outgoing browser call.
 *
 * Twilio holds the browser's leg unanswered until the callee picks up (the
 * TwiML's <Dial answerOnBridge="true">), and a client leg gets no early media,
 * so without this the caller hears silence while the phone rings — which reads
 * as "it is taking half a minute to connect". This plays the U.S. ringback
 * cadence locally, starting from the click that placed the call, and stops when
 * the call is answered or ends.
 */

const US_RINGBACK = {
  // 440 Hz + 480 Hz, two seconds on and four seconds off: what a U.S. carrier
  // plays to the caller, which is what the callee's network would send.
  toneHz: [440, 480],
  onMs: 2_000,
  offMs: 4_000,
  gain: 0.08,
};

type RingbackAudio = {
  context: AudioContext;
  gain: GainNode;
  oscillators: OscillatorNode[];
  timer: ReturnType<typeof setTimeout> | null;
};

let audio: RingbackAudio | null = null;
let playing = false;

function audioContextConstructor(): typeof AudioContext | null {
  if (typeof window === 'undefined') return null;
  const win = window as typeof window & { webkitAudioContext?: typeof AudioContext };
  return window.AudioContext ?? win.webkitAudioContext ?? null;
}

function ensureAudio(): RingbackAudio | null {
  if (audio) return audio;
  const AudioContextClass = audioContextConstructor();
  if (!AudioContextClass) return null;
  try {
    const context = new AudioContextClass();
    const gain = context.createGain();
    gain.gain.value = 0;
    gain.connect(context.destination);
    const oscillators = US_RINGBACK.toneHz.map((hz) => {
      const oscillator = context.createOscillator();
      oscillator.type = 'sine';
      oscillator.frequency.value = hz;
      oscillator.connect(gain);
      oscillator.start();
      return oscillator;
    });
    audio = { context, gain, oscillators, timer: null };
    return audio;
  } catch {
    return null;
  }
}

/** One ring: two seconds of tone, then silence until the next ring. */
function ringOnce(state: RingbackAudio): void {
  const { context, gain } = state;
  const now = context.currentTime;
  const onSeconds = US_RINGBACK.onMs / 1000;
  gain.gain.cancelScheduledValues(now);
  gain.gain.setValueAtTime(0, now);
  // Short ramps: a hard step would put a click on the line.
  gain.gain.linearRampToValueAtTime(US_RINGBACK.gain, now + 0.02);
  gain.gain.setValueAtTime(US_RINGBACK.gain, now + onSeconds - 0.02);
  gain.gain.linearRampToValueAtTime(0, now + onSeconds);
}

function ring(state: RingbackAudio): void {
  if (!playing) return;
  ringOnce(state);
  state.timer = setTimeout(() => ring(state), US_RINGBACK.onMs + US_RINGBACK.offMs);
}

/**
 * Start ringing. Silent no-op where audio is unavailable or the browser refuses
 * to resume the context; a silent ring is never a reason to fail a call.
 */
export function startOutboundRingback(): void {
  const state = ensureAudio();
  if (!state || playing) return;
  playing = true;
  const resumed = state.context.state === 'running' ? Promise.resolve() : state.context.resume();
  // The click that placed the call is a user gesture, so this normally runs at
  // once.
  void resumed
    .then(() => {
      if (playing && !state.timer) ring(state);
    })
    .catch(() => undefined);
}

/** Stop ringing. Safe to call when nothing is playing. */
export function stopOutboundRingback(): void {
  playing = false;
  const state = audio;
  if (!state) return;
  if (state.timer) clearTimeout(state.timer);
  state.timer = null;
  const now = state.context.currentTime;
  state.gain.gain.cancelScheduledValues(now);
  state.gain.gain.setValueAtTime(0, now);
}

/** Whether a ring is currently scheduled (tests and diagnostics). */
export function isOutboundRingbackPlaying(): boolean {
  return playing;
}
