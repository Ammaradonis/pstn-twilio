import { describe, expect, it } from 'vitest';

import {
  TAG_WHATSAPP_SEQUENCE,
  WHATSAPP_STEP_HOURS,
  WHATSAPP_TAGS,
  waLink,
  waLinkWithText,
  whatsappDigits,
  whatsappLinkNumber,
  whatsappLinkProblem,
  whatsappSequenceFor,
  whatsappWaitLabel,
} from './whatsapp';

describe('wa.me links', () => {
  it('drops the plus: wa.me does not accept it', () => {
    expect(waLink('+15127190123')).toBe('https://wa.me/15127190123');
    expect(waLink('+44 20 4572 6501')).toBe('https://wa.me/442045726501');
    expect(whatsappLinkProblem(waLink('+15127190123'))).toBeNull();
  });

  it('accepts the ways a sheet cell writes a number', () => {
    expect(whatsappDigits('(512) 719-0123')).toBe('15127190123');
    expect(whatsappDigits('512.719.0123')).toBe('15127190123');
    expect(whatsappDigits('1 512 719 0123')).toBe('15127190123');
    expect(whatsappDigits('+1 (512) 719-0123')).toBe('15127190123');
    expect(whatsappDigits('020 4572 6501')).toBe('442045726501');
    expect(whatsappDigits('+44 (0)20 4572 6501')).toBe('442045726501');
    expect(whatsappDigits('0044 20 4572 6501')).toBe('442045726501');
    expect(whatsappDigits('020 4572 6501', 'GB')).toBe('442045726501');
  });

  it('refuses what cannot be made international', () => {
    expect(whatsappDigits('')).toBeNull();
    expect(whatsappDigits('call the office')).toBeNull();
    expect(whatsappDigits('12345')).toBeNull();
    expect(whatsappDigits('1234567890123456')).toBeNull();
    expect(waLink('nope')).toBeNull();
  });

  it('names why a link cannot be sent', () => {
    expect(whatsappLinkProblem('https://wa.me/+15127190123')).toContain('the + is not accepted');
    expect(whatsappLinkProblem('https://wa.me/1 512 719 0123')).toContain('digits only');
    expect(whatsappLinkProblem('https://wa.me/05127190123')).toContain('country code');
    expect(whatsappLinkProblem('https://wa.me/12345')).toContain('complete international');
    expect(whatsappLinkProblem('http://wa.me/15127190123')).toContain('not a wa.me link');
    expect(whatsappLinkProblem('https://t.me/15127190123')).toContain('not a wa.me link');
    expect(whatsappLinkProblem(null)).toBe('no link');
  });

  it('reads the number back out of a link, query string and all', () => {
    expect(whatsappLinkNumber('https://wa.me/15127190123')).toBe('15127190123');
    expect(whatsappLinkNumber('https://wa.me/15127190123?text=hey')).toBe('15127190123');
    expect(whatsappLinkNumber('https://wa.me/15127190123#x')).toBe('15127190123');
    expect(whatsappLinkNumber('https://wa.me/')).toBeNull();
  });

  it('prefills the text as the phone will open it', () => {
    const link = waLinkWithText('+15127190123', 'Hey there & welcome');
    expect(link).toBe('https://wa.me/15127190123?text=Hey%20there%20%26%20welcome');
    expect(link).not.toContain('+');
  });
});

describe('the tag sequences', () => {
  it('maps every WhatsApp tag to one of the email sequences', () => {
    expect(WHATSAPP_TAGS).toHaveLength(Object.keys(TAG_WHATSAPP_SEQUENCE).length);
    expect(WHATSAPP_TAGS).toContain('Rang out');
    expect(TAG_WHATSAPP_SEQUENCE['Rang out']).toBe('rang-out');
    // The tag that already booked a demo never gets a WhatsApp pitch.
    expect(WHATSAPP_TAGS).not.toContain('Booked a demo');
  });

  it('picks the first tag that has a sequence, ignoring the others', () => {
    expect(whatsappSequenceFor(['Not available', 'Voicemail'])).toEqual({
      tag: 'Voicemail',
      key: 'voicemail',
    });
    expect(whatsappSequenceFor(['Booked a demo'])).toBeNull();
    expect(whatsappSequenceFor([])).toBeNull();
  });

  it('schedules the four steps within a week', () => {
    expect(WHATSAPP_STEP_HOURS).toHaveLength(4);
    expect(WHATSAPP_STEP_HOURS[0]).toBe(0);
    expect(WHATSAPP_STEP_HOURS[3]).toBeLessThan(24 * 8);
    // Each step comes after the one before it.
    for (let i = 1; i < WHATSAPP_STEP_HOURS.length; i++) {
      expect(WHATSAPP_STEP_HOURS[i]!).toBeGreaterThan(WHATSAPP_STEP_HOURS[i - 1]!);
    }
  });

  it('says how far off the next step is', () => {
    const now = Date.parse('2026-12-09T10:00:00Z');
    expect(whatsappWaitLabel(null, now)).toBe('now');
    expect(whatsappWaitLabel('2026-12-09T10:00:30Z', now)).toBe('now');
    expect(whatsappWaitLabel('2026-12-09T10:45:00Z', now)).toBe('45 min');
    expect(whatsappWaitLabel('2026-12-09T15:00:00Z', now)).toBe('5 h');
    expect(whatsappWaitLabel('2026-12-12T10:00:00Z', now)).toBe('3 days');
  });
});
