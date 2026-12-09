import { describe, expect, it } from 'vitest';

import {
  dialCountryCopy,
  dialCountryFor,
  keepsNationalFormat,
  type DialCountry,
} from './dial-country';

describe('dialCountryFor', () => {
  it('reads the numbering plan from the line country, then from the number', () => {
    expect(dialCountryFor('+436764641354', 'AT')).toBe('AT');
    expect(dialCountryFor('+436764641354', null)).toBe('AT');
    expect(dialCountryFor('+447911123456', null)).toBe('GB');
    expect(dialCountryFor('+15304419961', 'US')).toBe('US');
  });

  it('trusts the line country over the prefix when a carrier says so', () => {
    expect(dialCountryFor('+447911123456', 'AT')).toBe('AT');
    expect(dialCountryFor(null, 'GB')).toBe('GB');
  });

  it('defaults to the US plan for a line with nothing known about it', () => {
    expect(dialCountryFor(null, null)).toBe('US');
    expect(dialCountryFor(undefined, undefined)).toBe('US');
    expect(dialCountryFor('', '')).toBe('US');
  });
});

describe('keepsNationalFormat', () => {
  it('is true where a national number starts with a trunk zero', () => {
    expect(keepsNationalFormat('AT')).toBe(true);
    expect(keepsNationalFormat('GB')).toBe(true);
    expect(keepsNationalFormat('US')).toBe(false);
  });
});

describe('dialCountryCopy', () => {
  it('names a real example of the country in every message', () => {
    for (const country of ['US', 'GB', 'AT'] as DialCountry[]) {
      const copy = dialCountryCopy(country);
      expect(copy.placeholder).toMatch(/\d/);
      expect(copy.invalid).toMatch(/\d/);
      expect(copy.empty).toMatch(/\d/);
      expect(copy.pasteError.length).toBeGreaterThan(10);
    }
  });

  it('keeps the UK and US wording the Twilio page has always used', () => {
    expect(dialCountryCopy('GB').placeholder).toBe('020 7946 0018');
    expect(dialCountryCopy('GB').pasteError).toBe(
      'Copy one complete UK phone number, or text containing just one phone number.',
    );
    expect(dialCountryCopy('US').placeholder).toBe('+1 530-441-9961');
    expect(dialCountryCopy('US').hint).toBeNull();
  });

  it('tells an Austrian user what to type and what Paste does', () => {
    expect(dialCountryCopy('AT').placeholder).toBe('0664 1234567');
    expect(dialCountryCopy('AT').invalid).toContain('01 531 13');
    expect(dialCountryCopy('AT').hint).toContain('+43');
  });
});
