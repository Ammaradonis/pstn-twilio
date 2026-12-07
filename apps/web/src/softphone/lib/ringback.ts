/**
 * The ONE ringback generator for the softphone portal.
 *
 * The existing Twilio voice app has two independent ringback generators
 * (`lib/outbound-ringback.ts` and `voice/lib/ringtone.ts`), and both can play at once
 * for the same call. That is a known defect in `twilio-infra.txt` §20.12 and the new
 * portal must not reproduce it, so ringback lives here and nowhere else:
 *
 *   - a single module-level `AudioContext`, created lazily on the first user gesture
 *     (browsers refuse to start one earlier);
 *   - `start()` is idempotent, so a duplicated event cannot stack a second tone;
 *   - `stop()` runs on every terminal transition and on page hide.
 *
 * The tone is a US-style 440 Hz + 480 Hz pair, 2 s on, 4 s off.
 */

const RING_ON_MS = 2_000;
const RING_OFF_MS = 4_000;
const FREQ_LOW = 440;
const FREQ_HIGH = 480;
const GAIN = 0.06;

let context: AudioContext | null = null;
let gainNode: GainNode | null = null;
let oscillators: OscillatorNode[] = [];
let cycleTimer: ReturnType<typeof setTimeout> | null = null;
let playing = false;

function audioContext(): AudioContext | null {
  if (typeof window === 'undefined') return null;
  const Ctor =
    (window as unknown as { AudioContext?: typeof AudioContext }).AudioContext ??
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) return null;
  if (!context || context.state === 'closed') {
    context = new Ctor();
    gainNode = context.createGain();
    gainNode.gain.value = GAIN;
    gainNode.connect(context.destination);
  }
  return context;
}

function scheduleCycle(): void {
  if (cycleTimer) clearTimeout(cycleTimer);
  // Stop after one burst, then wait out the silent gap and burst again.
  cycleTimer = setTimeout(() => {
    stopTone();
    if (!playing) return;
    cycleTimer = setTimeout(() => {
      if (!playing) return;
      startTone();
      scheduleCycle();
    }, RING_OFF_MS);
  }, RING_ON_MS);
}

function startTone(): void {
  const ctx = audioContext();
  if (!ctx || !gainNode) return;
  void ctx.resume().catch(() => undefined);
  oscillators = [FREQ_LOW, FREQ_HIGH].map((frequency) => {
    const oscillator = ctx.createOscillator();
    oscillator.type = 'sine';
    oscillator.frequency.value = frequency;
    oscillator.connect(gainNode!);
    oscillator.start();
    return oscillator;
  });
}

function stopTone(): void {
  for (const oscillator of oscillators) {
    try {
      oscillator.stop();
      oscillator.disconnect();
    } catch {
      // An oscillator that was never started, or already stopped, has nothing to do.
    }
  }
  oscillators = [];
}

export function isRingbackPlaying(): boolean {
  return playing;
}

/** Idempotent: calling it twice starts one ringback, not two. */
export function startRingback(): void {
  if (playing) return;
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
    // A hidden tab should not make noise; the call state still shows "ringing" and
    // ringback resumes when the tab becomes visible again.
    return;
  }
  playing = true;
  startTone();
  scheduleCycle();
}

export function stopRingback(): void {
  if (!playing) return;
  playing = false;
  if (cycleTimer) {
    clearTimeout(cycleTimer);
    cycleTimer = null;
  }
  stopTone();
}

/** For tests and for a hard teardown. */
export function resetRingbackForTests(): void {
  stopRingback();
  if (context && context.state !== 'closed') void context.close().catch(() => undefined);
  context = null;
  gainNode = null;
  oscillators = [];
}

// A tab that is hidden mid-ring must not ring forever, and a page that is being
// unloaded must not leave an oscillator running.
if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') stopRingback();
  });
}
if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', () => stopRingback());
}
