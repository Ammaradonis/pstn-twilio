import { beforeEach, describe, expect, it } from 'vitest';

import { parseMagentaNumber, readMagentaLine, writeMagentaLine } from './magenta-line';

describe('parseMagentaNumber', () => {
  it.each([
    ['0664 1234567', '+436641234567'],
    ['06641234567', '+436641234567'],
    ['+43 664 1234567', '+436641234567'],
    ['+43 (0)664 1234567', '+436641234567'],
    ['0043 664 1234567', '+436641234567'],
    ['01 531 13', '+43153113'],
  ])('accepts %s', (input, expected) => {
    expect(parseMagentaNumber(input)).toBe(expected);
  });

  it.each(['', '0664', 'not a number', '+1 530 441 9961', '+49 30 1234567'])(
    'rejects %s',
    (input) => {
      // The flat rate this page relies on is the Austrian one.
      expect(parseMagentaNumber(input)).toBeNull();
    },
  );
});

describe('the stored line', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it('starts empty, because the number is not in the repository', () => {
    expect(readMagentaLine()).toEqual({ e164: null, label: 'Magenta eSIM' });
  });

  it('remembers the number it was given', () => {
    writeMagentaLine('+436641234567');
    expect(readMagentaLine().e164).toBe('+436641234567');
  });

  it('normalizes what it read back, and drops a corrupt entry', () => {
    window.localStorage.setItem('magenta.line', JSON.stringify({ e164: '0664 1234567' }));
    expect(readMagentaLine().e164).toBe('+436641234567');

    window.localStorage.setItem('magenta.line', '{not json');
    expect(readMagentaLine().e164).toBeNull();
  });

  it('forgets the number when it is cleared', () => {
    writeMagentaLine('+436641234567');
    writeMagentaLine(null);
    expect(readMagentaLine().e164).toBeNull();
    expect(window.localStorage.getItem('magenta.line')).toBeNull();
  });
});
