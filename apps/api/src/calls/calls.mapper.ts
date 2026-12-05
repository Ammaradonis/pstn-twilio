import type { Call, CallRecording } from '@prisma/client';
import type { CallDto, CallRecordingDto } from '@pstn-twilio/shared';

type CallWithRecordings = Call & { recordings?: CallRecording[] };

function payloadValue(raw: unknown, key: string): unknown {
  if (!raw || typeof raw !== 'object') return undefined;
  return (raw as Record<string, unknown>)[key];
}

/** Twilio sends the destination leg's SIP status as a string ("603", or ""). */
export function parseSipResponseCode(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * The destination's own explanation for a call that never connected, read from
 * the stored webhook payload: its SIP response (603 declined, 486 busy…) and
 * Twilio's error code (13224 invalid number).
 */
export function callOutcomeCodes(rawPayload: unknown): {
  sipResponseCode: number | null;
  errorCode: string | null;
} {
  const errorCode = payloadValue(rawPayload, 'ErrorCode');
  return {
    sipResponseCode: parseSipResponseCode(payloadValue(rawPayload, 'SipResponseCode')),
    errorCode:
      errorCode === undefined || errorCode === null || errorCode === '' ? null : String(errorCode),
  };
}

export function mapCall(row: CallWithRecordings): CallDto {
  return {
    id: row.id,
    phoneNumberId: row.phoneNumberId,
    twilioCallSid: row.twilioCallSid,
    direction: row.direction,
    from: row.fromE164,
    to: row.toE164,
    selectedCallerId: row.selectedCallerId,
    destination: row.destinationE164,
    status: row.status,
    durationSeconds: row.durationSeconds,
    startedAt: (row.startedAt ?? row.createdAt).toISOString(),
    answeredAt: row.answeredAt?.toISOString() ?? null,
    endedAt: row.endedAt?.toISOString() ?? null,
    ...callOutcomeCodes(row.rawPayload),
    recordings: (row.recordings ?? []).map(mapCallRecording),
  };
}

export function mapCallRecording(row: CallRecording): CallRecordingDto {
  return {
    id: row.id,
    twilioCallSid: row.twilioCallSid,
    twilioRecordingSid: row.twilioRecordingSid,
    recordingUrl: row.recordingUrl,
    status: row.status,
    durationSeconds: row.durationSeconds,
    channels: row.channels,
    source: row.source,
    track: row.track,
    contentType: row.contentType,
    storedAt: row.storedAt?.toISOString() ?? null,
    startedAt: row.startedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

export function encodeCursor(createdAt: Date, id: string): string {
  return Buffer.from(JSON.stringify({ t: createdAt.toISOString(), id }), 'utf8').toString(
    'base64url',
  );
}

export function decodeCursor(cursor: string): { t: string; id: string } | null {
  try {
    const json = Buffer.from(cursor, 'base64url').toString('utf8');
    const parsed = JSON.parse(json) as { t?: unknown; id?: unknown };
    if (typeof parsed.t !== 'string' || typeof parsed.id !== 'string') return null;
    return { t: parsed.t, id: parsed.id };
  } catch {
    return null;
  }
}
