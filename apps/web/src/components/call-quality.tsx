import type { CallAudioSummary, CallQuality } from '../hooks/use-voice-device';

type Tone = 'good' | 'fair' | 'poor' | 'unknown';

// Twilio's network guidance for good call audio: round-trip time under 200 ms,
// jitter under 30 ms, packet loss under 3%, and a MOS of 4 or better.
function rttTone(ms: number | null): Tone {
  if (ms === null) return 'unknown';
  return ms > 400 ? 'poor' : ms > 200 ? 'fair' : 'good';
}
function jitterTone(ms: number | null): Tone {
  if (ms === null) return 'unknown';
  return ms > 30 ? 'poor' : ms > 15 ? 'fair' : 'good';
}
function lossTone(pct: number | null): Tone {
  if (pct === null) return 'unknown';
  return pct > 3 ? 'poor' : pct > 1 ? 'fair' : 'good';
}
function mosTone(mos: number | null): Tone {
  if (mos === null) return 'unknown';
  return mos < 3.5 ? 'poor' : mos < 4 ? 'fair' : 'good';
}

const TONE_STYLES: Record<Tone, string> = {
  good: 'border-emerald-200 bg-emerald-50 text-emerald-800',
  fair: 'border-amber-200 bg-amber-50 text-amber-800',
  poor: 'border-rose-200 bg-rose-50 text-rose-800',
  unknown: 'border-slate-200 bg-slate-50 text-slate-500',
};

const WARNING_MESSAGES: Record<string, string> = {
  'high-rtt':
    'High latency: the other person hears you late, so you may talk over each other. Close large uploads or streams, or move closer to your Wi-Fi.',
  'high-jitter':
    'Unstable connection: audio may sound robotic or break up. A wired connection helps.',
  'high-packet-loss': 'Packets are being lost: audio will break up. A wired connection helps.',
  'high-packets-lost-fraction':
    'Sustained packet loss: audio will break up. A wired connection helps.',
  'low-mos': 'Poor call quality on this connection.',
  'constant-audio-input-level':
    'No sound is coming from your microphone. Check the selected microphone and that it is not muted.',
  'constant-audio-output-level':
    'No sound is arriving from the other side. They may be muted, or their audio is not reaching you.',
  'low-bytes-sent': 'Your audio stopped sending. Check your connection.',
  'low-bytes-received': "The other side's audio stopped arriving. Check your connection.",
  'ice-connectivity-lost': 'The media connection dropped. Reconnecting…',
};

function Metric({ label, value, tone }: { label: string; value: string; tone: Tone }) {
  return (
    <span
      className={`inline-flex items-baseline gap-1 rounded border px-2 py-0.5 text-xs ${TONE_STYLES[tone]}`}
    >
      <span className="text-[10px] uppercase tracking-wide opacity-75">{label}</span>
      <span className="font-mono font-medium">{value}</span>
    </span>
  );
}

function format(value: number | null, digits: number, unit: string): string {
  return value === null ? '—' : `${value.toFixed(digits)}${unit}`;
}

export function CallQualityPanel({
  quality,
  warnings,
}: {
  quality: CallQuality | null;
  warnings: string[];
}) {
  const messages = [...new Set(warnings.map((w) => WARNING_MESSAGES[w]).filter(Boolean))];
  // e.g. "opus · via frankfurt": the codec, and the edge where the audio enters Twilio.
  const route = [quality?.codec, quality?.edge && `via ${quality.edge}`]
    .filter(Boolean)
    .join(' · ');

  return (
    <div className="mt-3 rounded border border-slate-200 p-3" aria-label="Call quality">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="mr-1 text-xs font-medium text-slate-600">Connection</span>
        <Metric
          label="Latency"
          value={format(quality?.rttMs ?? null, 0, ' ms')}
          tone={rttTone(quality?.rttMs ?? null)}
        />
        <Metric
          label="Jitter"
          value={format(quality?.jitterMs ?? null, 0, ' ms')}
          tone={jitterTone(quality?.jitterMs ?? null)}
        />
        <Metric
          label="Loss"
          value={format(quality?.packetLossPct ?? null, 1, '%')}
          tone={lossTone(quality?.packetLossPct ?? null)}
        />
        <Metric
          label="MOS"
          value={format(quality?.mos ?? null, 1, '')}
          tone={mosTone(quality?.mos ?? null)}
        />
        {route && (
          <span className="text-[11px] uppercase tracking-wide text-slate-500">{route}</span>
        )}
      </div>
      <div className="mt-2 grid gap-1.5 sm:grid-cols-2">
        <LevelMeter label="Your microphone" level={quality?.micLevel ?? null} />
        <LevelMeter label="Their audio" level={quality?.remoteLevel ?? null} />
      </div>
      {messages.length > 0 && (
        <ul className="mt-2 space-y-1" role="alert">
          {messages.map((message) => (
            <li key={message} className="text-xs text-rose-700">
              {message}
            </li>
          ))}
        </ul>
      )}
      <p className="mt-2 text-[11px] text-slate-500">
        On speakers? Headphones stop the other person hearing an echo of their own voice.
      </p>
    </div>
  );
}

/** A live level bar: speech sits around 5–30 % of full scale, silence near 0. */
function LevelMeter({ label, level }: { label: string; level: number | null }) {
  // Square root, so quiet speech still moves the bar visibly.
  const width = level === null ? 0 : Math.round(Math.min(1, Math.sqrt(level) * 1.6) * 100);
  return (
    <div className="flex items-center gap-2 text-xs text-slate-600">
      <span className="w-28 shrink-0">{label}</span>
      <span
        className="h-1.5 flex-1 overflow-hidden rounded-full bg-slate-100"
        role="meter"
        aria-label={`${label} level`}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={width}
      >
        <span
          className={`block h-full rounded-full ${level !== null && level >= 0.01 ? 'bg-emerald-500' : 'bg-slate-300'}`}
          style={{ width: `${width}%` }}
        />
      </span>
    </div>
  );
}

function share(active: number, total: number): string {
  return `${active} of ${total} s`;
}

/**
 * The finished call's audio, so "they couldn't hear me" can be checked after the fact:
 * whether each side carried sound, and how the connection held up. Levels only.
 */
export function LastCallAudioPanel({ summary }: { summary: CallAudioSummary }) {
  // A few seconds is not enough to judge silence: ringing and a quick hang-up look the same.
  const judged = summary.seconds >= 5;
  const micSilent = judged && summary.micActiveSeconds === 0;
  const remoteSilent = judged && summary.remoteActiveSeconds === 0;
  const details = [
    summary.packetLossPct !== null && `loss ${summary.packetLossPct.toFixed(1)}%`,
    summary.mosAverage !== null &&
      `MOS ${summary.mosAverage.toFixed(1)}${summary.mosMin !== null ? ` (lowest ${summary.mosMin.toFixed(1)})` : ''}`,
    summary.jitterMsAverage !== null && `jitter ${Math.round(summary.jitterMsAverage)} ms`,
    summary.codec,
  ].filter(Boolean);
  return (
    <div
      className={`mt-3 rounded border p-3 text-xs ${micSilent || remoteSilent ? 'border-amber-300 bg-amber-50 text-amber-900' : 'border-slate-200 text-slate-600'}`}
      aria-label="Last call audio"
    >
      <p className="font-medium text-slate-700">Last call audio</p>
      <p className="mt-1">
        Your microphone:{' '}
        {micSilent
          ? 'no sound at all — the other person likely heard nothing.'
          : `sound in ${share(summary.micActiveSeconds, summary.seconds)}.`}
      </p>
      <p>
        Their audio:{' '}
        {remoteSilent
          ? 'no sound arrived from their side.'
          : `sound in ${share(summary.remoteActiveSeconds, summary.seconds)}.`}
      </p>
      {details.length > 0 && <p className="mt-1 text-slate-500">{details.join(' · ')}</p>}
    </div>
  );
}
