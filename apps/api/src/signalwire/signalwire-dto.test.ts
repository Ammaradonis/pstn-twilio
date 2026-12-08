import { randomUUID } from 'node:crypto';

import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { describe, expect, it } from 'vitest';

import { SignalwireCallReportDto } from './signalwire.dto';

/** Same options as the live ValidationPipe (signalwire-main.ts). */
const OPTIONS = { whitelist: true, forbidNonWhitelisted: true };

function mediaReport(media: Record<string, unknown>) {
  return plainToInstance(SignalwireCallReportDto, {
    intentId: randomUUID(),
    deviceId: randomUUID(),
    event: 'media_stats',
    media,
  });
}

describe('SignalwireCallReportDto media summary', () => {
  it('accepts per-direction audio levels (levels only, never audio)', async () => {
    const errors = await validate(
      mediaReport({
        codec: 'opus',
        packetsSent: 1810,
        packetsReceived: 1800,
        audioInLevel: 0.1581,
        audioInSeconds: 36,
        audioOutLevel: 0.1,
        audioOutSeconds: 36,
        concealedPercent: 0.4,
      }),
      OPTIONS,
    );
    expect(errors).toEqual([]);
  });

  it('still accepts an older client without the audio fields', async () => {
    expect(await validate(mediaReport({ codec: 'opus', packetsSent: 10 }), OPTIONS)).toEqual([]);
  });

  it('refuses impossible levels and unknown fields', async () => {
    for (const bad of [
      { audioInLevel: 1.5 },
      { audioOutLevel: -0.1 },
      { concealedPercent: 120 },
      { sdp: 'v=0' },
    ]) {
      const errors = await validate(mediaReport(bad), OPTIONS);
      expect(errors.length).toBeGreaterThan(0);
    }
  });
});
