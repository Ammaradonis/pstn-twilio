import type { SignalwireMediaSummary } from '@pstn-twilio/shared';

/**
 * A compact, privacy-preserving getStats() summary: states, candidate TYPES, codec,
 * counters and audio LEVELS per direction. No SDP, no IP addresses, no ports, no audio.
 */
export async function summarizeSignalwireMedia(
  pc: RTCPeerConnection | null | undefined,
): Promise<SignalwireMediaSummary | null> {
  if (!pc) return null;
  let stats: RTCStatsReport;
  try {
    stats = await pc.getStats();
  } catch {
    return null;
  }
  const byId = new Map<string, Record<string, unknown>>();
  stats.forEach((report) => byId.set(report.id, report as unknown as Record<string, unknown>));
  let pair: Record<string, unknown> | undefined;
  let inbound: Record<string, unknown> | undefined;
  let outbound: Record<string, unknown> | undefined;
  let transport: Record<string, unknown> | undefined;
  let source: Record<string, unknown> | undefined;
  for (const report of byId.values()) {
    if (report.type === 'transport') transport = report;
    if (
      report.type === 'candidate-pair' &&
      (report.nominated || report.selected) &&
      report.state === 'succeeded'
    )
      pair = report;
    if (report.type === 'inbound-rtp' && report.kind === 'audio') inbound = report;
    if (report.type === 'outbound-rtp' && report.kind === 'audio') outbound = report;
    if (report.type === 'media-source' && report.kind === 'audio') source = report;
  }
  if (!pair && transport?.selectedCandidatePairId)
    pair = byId.get(String(transport.selectedCandidatePairId));
  const local = pair ? byId.get(String(pair.localCandidateId)) : undefined;
  const codec = inbound?.codecId
    ? byId.get(String(inbound.codecId))
    : outbound?.codecId
      ? byId.get(String(outbound.codecId))
      : undefined;
  const num = (value: unknown) =>
    typeof value === 'number' && Number.isFinite(value) ? value : null;
  // RMS over the call: sqrt(totalAudioEnergy / totalSamplesDuration) (WebRTC stats spec).
  const rms = (report: Record<string, unknown> | undefined) => {
    const energy = num(report?.totalAudioEnergy);
    const seconds = num(report?.totalSamplesDuration);
    if (energy === null || seconds === null || seconds <= 0) return null;
    return round(Math.sqrt(Math.max(0, energy) / seconds), 4);
  };
  const seconds = (report: Record<string, unknown> | undefined) => {
    const value = num(report?.totalSamplesDuration);
    return value === null ? null : round(value, 1);
  };
  const received = num(inbound?.totalSamplesReceived);
  const concealed = num(inbound?.concealedSamples);
  return {
    iceState: pc.iceConnectionState ?? null,
    dtlsState: (transport?.dtlsState as string | undefined) ?? null,
    selectedCandidateType: (local?.candidateType as string | undefined) ?? null,
    selectedProtocol: (local?.protocol as string | undefined) ?? null,
    codec: typeof codec?.mimeType === 'string' ? codec.mimeType.replace(/^audio\//i, '') : null,
    packetsSent: num(outbound?.packetsSent),
    packetsReceived: num(inbound?.packetsReceived),
    packetsLost: num(inbound?.packetsLost),
    jitterMs: num(inbound?.jitter) !== null ? Math.round((inbound!.jitter as number) * 1000) : null,
    roundTripMs:
      num(pair?.currentRoundTripTime) !== null
        ? Math.round((pair!.currentRoundTripTime as number) * 1000)
        : null,
    audioInLevel: rms(inbound),
    audioInSeconds: seconds(inbound),
    audioOutLevel: rms(source),
    audioOutSeconds: seconds(source),
    concealedPercent:
      received !== null && received > 0 && concealed !== null
        ? round((concealed / received) * 100, 1)
        : null,
  };
}

/**
 * True when the summary carries real RTP counters. A connection that has already been closed
 * (JsSIP closes it before it reports the end of a call) answers getStats() without them.
 */
export function hasSignalwireRtp(summary: SignalwireMediaSummary | null): boolean {
  return Boolean(summary && (summary.packetsSent !== null || summary.packetsReceived !== null));
}

function round(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}
