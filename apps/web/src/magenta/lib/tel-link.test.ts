import { afterEach, describe, expect, it, vi } from 'vitest';

import { detectCallHandoff, handoffHint, isDialableTelTarget, launchTel, telUrl } from './tel-link';

describe('telUrl', () => {
  it('turns an E.164 number into the link the phone app takes', () => {
    expect(telUrl('+436641234567')).toBe('tel:+436641234567');
    expect(telUrl('+43 664 123 4567')).toBe('tel:+436641234567');
    expect(telUrl('+43 (664) 123-4567')).toBe('tel:+436641234567');
  });
});

describe('isDialableTelTarget', () => {
  it('accepts a complete international number and nothing else', () => {
    expect(isDialableTelTarget('+436641234567')).toBe(true);
    expect(isDialableTelTarget('+15304419961')).toBe(true);
    expect(isDialableTelTarget('0664 1234567')).toBe(false);
    expect(isDialableTelTarget('+43')).toBe(false);
    expect(isDialableTelTarget(null)).toBe(false);
    expect(isDialableTelTarget(undefined)).toBe(false);
    expect(isDialableTelTarget('+0123456')).toBe(false);
  });
});

describe('launchTel', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('clicks a tel: anchor and cleans it up', () => {
    const hrefs: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      hrefs.push(this.getAttribute('href') ?? '');
    });

    expect(launchTel('+436641234567')).toBe(true);

    expect(hrefs).toEqual(['tel:+436641234567']);
    expect(document.querySelectorAll('a[href^="tel:"]').length).toBe(0);
  });

  it('does not navigate for a number a tel: link cannot carry', () => {
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click');
    expect(launchTel('0664 1234567')).toBe(false);
    expect(click).not.toHaveBeenCalled();
  });
});

describe('detectCallHandoff', () => {
  it.each([
    ['Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15', 'iphone'],
    ['Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15', 'ipad'],
    ['Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36', 'android'],
    ['Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15', 'mac'],
    ['Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131', 'windows'],
    ['', 'other'],
    [undefined, 'other'],
  ])('names the device behind a tel: link for %s', (userAgent, expected) => {
    expect(detectCallHandoff(userAgent)).toBe(expected);
  });

  it('describes what each device does with the link', () => {
    expect(handoffHint('iphone')).toContain('Magenta eSIM');
    expect(handoffHint('windows')).toContain('Phone Link');
    expect(handoffHint('mac')).toContain('Calls from iPhone');
  });
});
