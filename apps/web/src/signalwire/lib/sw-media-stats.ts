import type { SignalwireMediaSummary } from '@pstn-twilio/shared';

/**
 * A compact, privacy-preserving getStats() summary: states, candidate TYPES, codec and
 * counters. No SDP, no IP addresses, no ports.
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
  };
}
