/**
 * The Twilio voice edge is where a call's audio enters Twilio's network. For a
 * caller in the EU talking to someone in the U.S., that must be Frankfurt: an
 * American edge would send the same audio across the Atlantic twice.
 */
import { describe, expect, it } from 'vitest';

import { edgesForTimeZone, timeZoneRegion } from './voice-edges';

describe('voice edge for a caller', () => {
  it('sends a caller in the EU to Frankfurt', () => {
    expect(edgesForTimeZone('Europe/Vienna')).toEqual(['frankfurt', 'dublin', 'ashburn']);
    expect(edgesForTimeZone('Europe/London')[0]).toBe('frankfurt');
  });

  it('sends a caller in the U.S. to Ashburn', () => {
    expect(edgesForTimeZone('America/Chicago')).toEqual(['ashburn', 'umatilla', 'frankfurt']);
  });

  it('keeps South America on the São Paulo edge', () => {
    expect(edgesForTimeZone('America/Sao_Paulo')[0]).toBe('sao-paulo');
    expect(edgesForTimeZone('America/Bogota')[0]).toBe('sao-paulo');
  });

  it('serves Asia and Oceania from their own region', () => {
    expect(edgesForTimeZone('Asia/Kolkata')).toEqual(['singapore', 'tokyo']);
    expect(edgesForTimeZone('Australia/Sydney')).toEqual(['sydney', 'singapore']);
  });

  it('never puts a caller on the far side of an ocean as a fallback', () => {
    // Every fallback for an EU caller stays in Europe until the last resort.
    expect(edgesForTimeZone('Europe/Paris').slice(0, 2)).toEqual(['frankfurt', 'dublin']);
  });

  it('falls back to the European order for an unknown time zone', () => {
    expect(edgesForTimeZone(undefined)[0]).toBe('frankfurt');
    expect(edgesForTimeZone('')[0]).toBe('frankfurt');
    expect(edgesForTimeZone('not a time zone')[0]).toBe('frankfurt');
    expect(edgesForTimeZone('a/b/c')[0]).toBe('frankfurt');
  });

  it('reads the area of a time zone whatever its casing', () => {
    expect(timeZoneRegion('europe/vienna')).toBe('Europe');
    expect(timeZoneRegion('America/New_York')).toBe('America');
    expect(timeZoneRegion('UTC')).toBe('Utc');
    expect(timeZoneRegion(undefined)).toBe('');
  });

  it('returns a copy, so one caller cannot reorder another caller’s edges', () => {
    const first = edgesForTimeZone('Europe/Vienna');
    first.unshift('ashburn');
    expect(edgesForTimeZone('Europe/Vienna')[0]).toBe('frankfurt');
  });
});
