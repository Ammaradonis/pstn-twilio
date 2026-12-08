import { describe, expect, it } from 'vitest';

import { hasSignalwireRtp, summarizeSignalwireMedia } from './sw-media-stats';

/** A live call's getStats(): 10 s of audio each way. */
function liveSignalwireStats(): Record<string, unknown>[] {
  return [
    { id: 't1', type: 'transport', dtlsState: 'connected', selectedCandidatePairId: 'p1' },
    {
      id: 'p1',
      type: 'candidate-pair',
      state: 'succeeded',
      nominated: true,
      localCandidateId: 'l1',
      currentRoundTripTime: 0.034,
    },
    {
      id: 'l1',
      type: 'local-candidate',
      candidateType: 'srflx',
      protocol: 'udp',
      address: '198.51.100.7',
      port: 50000,
    },
    { id: 'c1', type: 'codec', mimeType: 'audio/opus' },
    {
      id: 'in1',
      type: 'inbound-rtp',
      kind: 'audio',
      codecId: 'c1',
      packetsReceived: 500,
      packetsLost: 2,
      jitter: 0.012,
      totalAudioEnergy: 0.5,
      totalSamplesDuration: 10,
      totalSamplesReceived: 480_000,
      concealedSamples: 4_800,
    },
    { id: 'out1', type: 'outbound-rtp', kind: 'audio', codecId: 'c1', packetsSent: 505 },
    {
      id: 'ms1',
      type: 'media-source',
      kind: 'audio',
      totalAudioEnergy: 2,
      totalSamplesDuration: 10,
    },
  ];
}

function fakeSignalwirePc(reports: Record<string, unknown>[], iceConnectionState = 'connected') {
  return {
    iceConnectionState,
    getStats: async () => new Map(reports.map((report) => [String(report.id), report])),
  } as unknown as RTCPeerConnection;
}

describe('summarizeSignalwireMedia', () => {
  it('reports counters and per-direction audio levels, never addresses', async () => {
    const summary = await summarizeSignalwireMedia(fakeSignalwirePc(liveSignalwireStats()));
    expect(summary).toEqual({
      iceState: 'connected',
      dtlsState: 'connected',
      selectedCandidateType: 'srflx',
      selectedProtocol: 'udp',
      codec: 'opus',
      packetsSent: 505,
      packetsReceived: 500,
      packetsLost: 2,
      jitterMs: 12,
      roundTripMs: 34,
      audioInLevel: 0.2236, // sqrt(0.5 / 10)
      audioInSeconds: 10,
      audioOutLevel: 0.4472, // sqrt(2 / 10)
      audioOutSeconds: 10,
      concealedPercent: 1,
    });
    expect(JSON.stringify(summary)).not.toMatch(/198\.51\.100\.7|50000/);
    expect(hasSignalwireRtp(summary)).toBe(true);
  });

  it('a closed connection yields no RTP counters (why sampling happens during the call)', async () => {
    const closed = await summarizeSignalwireMedia(
      fakeSignalwirePc([{ id: 't1', type: 'transport', dtlsState: 'closed' }], 'closed'),
    );
    expect(closed?.packetsSent).toBeNull();
    expect(closed?.audioInLevel).toBeNull();
    expect(hasSignalwireRtp(closed)).toBe(false);
    expect(hasSignalwireRtp(null)).toBe(false);
  });

  it('a silent line reads as level 0, not as missing', async () => {
    const reports = liveSignalwireStats().map((report) =>
      report.type === 'inbound-rtp' ? { ...report, totalAudioEnergy: 0 } : report,
    );
    const summary = await summarizeSignalwireMedia(fakeSignalwirePc(reports));
    expect(summary?.audioInLevel).toBe(0);
    expect(summary?.audioInSeconds).toBe(10);
  });
});
