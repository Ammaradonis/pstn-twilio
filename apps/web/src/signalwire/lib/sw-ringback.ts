/**
 * The ONE ringback generator of the SignalWire portal.
 *
 * Rules: one lazily created AudioContext; `start` is idempotent so a duplicated event
 * cannot stack a second tone; `stop` runs on every non-ringing state, on early media (the
 * carrier's own audio then plays instead — never both) and on page hide.
 * US ringback: 440 Hz + 480 Hz, 2 s on, 4 s off.
 */

const ON_MS = 2_000;
const OFF_MS = 4_000;

let context: AudioContext | null = null;
let gain: GainNode | null = null;
let oscillators: OscillatorNode[] = [];
let timer: ReturnType<typeof setTimeout> | null = null;
let playing = false;

function ctx(): AudioContext | null {
  if (typeof window === 'undefined') return null;
  const Ctor =
    (window as unknown as { AudioContext?: typeof AudioContext }).AudioContext ??
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) return null;
  if (!context || context.state === 'closed') {
    context = new Ctor();
    gain = context.createGain();
    gain.gain.value = 0.06;
    gain.connect(context.destination);
  }
  return context;
}

function toneOn(): void {
  const audio = ctx();
  if (!audio || !gain) return;
  void audio.resume().catch(() => undefined);
  oscillators = [440, 480].map((frequency) => {
    const oscillator = audio.createOscillator();
    oscillator.frequency.value = frequency;
    oscillator.connect(gain!);
    oscillator.start();
    return oscillator;
  });
}

function toneOff(): void {
  for (const oscillator of oscillators) {
    try {
      oscillator.stop();
      oscillator.disconnect();
    } catch {
      // already stopped
    }
  }
  oscillators = [];
}

function cycle(): void {
  timer = setTimeout(() => {
    toneOff();
    if (!playing) return;
    timer = setTimeout(() => {
      if (!playing) return;
      toneOn();
      cycle();
    }, OFF_MS);
  }, ON_MS);
}

export function startSignalwireRingback(): void {
  if (playing) return;
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
  playing = true;
  toneOn();
  cycle();
}

export function stopSignalwireRingback(): void {
  if (!playing) return;
  playing = false;
  if (timer) clearTimeout(timer);
  timer = null;
  toneOff();
}

export function isSignalwireRingbackPlaying(): boolean {
  return playing;
}

if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') stopSignalwireRingback();
  });
}
if (typeof window !== 'undefined')
  window.addEventListener('pagehide', () => stopSignalwireRingback());
