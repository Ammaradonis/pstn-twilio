import { describe, expect, it } from 'vitest';

import { normalizeDialablePhoneNumber } from './phone';

describe('normalizeDialablePhoneNumber', () => {
  it.each([
    ['020 7946 0018', '+442079460018'],
    ['0161 496 0123', '+441614960123'],
    ['07458 904436', '+447458904436'],
    ['7458904436', '+447458904436'],
    ['447458904436', '+447458904436'],
    ['0044 20 7946 0018', '+442079460018'],
    ['+44 (0)20 7946 0018', '+442079460018'],
    ['＋44 (0)20 7946–0018', '+442079460018'],
    ['Studio at 22 High Street SW1A 1AA\nTelephone: 020 7946 0018\nReviews 41', '+442079460018'],
    ['Call 020 7946 0018 ext. 123', '+442079460018'],
    ['+1 530-441-9961', '+15304419961'],
  ])('normalizes UK-line clipboard %s', (input, expected) => {
    expect(normalizeDialablePhoneNumber(input, 'GB')).toBe(expected);
  });

  it.each([
    '',
    '020 7946',
    '22 High Street SW1A 1AA',
    '999',
    '020 7946 0018 or 0161 496 0123',
    '5304419961',
  ])(
    'does not auto-dial incomplete, ambiguous, or US national text on the UK line: %s',
    (input) => {
      expect(normalizeDialablePhoneNumber(input, 'GB')).toBeNull();
    },
  );
  // Austrian national dialling for the Magenta eSIM page: the trunk zero is
  // dropped in E.164, exactly as the UK line drops it.
  it.each([
    ['0664 1234567', '+436641234567'],
    ['01 531 13', '+43153113'],
    ['+43 664 1234567', '+436641234567'],
    ['+43 (0)664 1234567', '+436641234567'],
    ['0043 664 1234567', '+436641234567'],
    ['＋43 664 123 – 4567', '+436641234567'],
    ['Firma Muster GmbH\nTelefon: 0664 1234567\nE-Mail: office@example.at', '+436641234567'],
    ['0664 1234567 ext. 12', '+436641234567'],
  ])('normalizes Austrian-line clipboard %s', (input, expected) => {
    expect(normalizeDialablePhoneNumber(input, 'AT')).toBe(expected);
  });

  it.each(['', '0664 123', '1010 Wien', '999', '0664 1234567 or 0662 123456'])(
    'does not auto-dial incomplete or ambiguous text on the Austrian line: %s',
    (input) => {
      expect(normalizeDialablePhoneNumber(input, 'AT')).toBeNull();
    },
  );

  it.each([
    ['+1 530-441-9961', '+15304419961'],
    ['530-441-9961', '+15304419961'],
    ['(530) 441-9961', '+15304419961'],
    ['( 530 ) 441 - 9961', '+15304419961'],
    ['[530] 441-9961', '+15304419961'],
    ['[ 530 ] 441 - 9961', '+15304419961'],
    ['{530} 441-9961', '+15304419961'],
    ['{ 530 } 441 - 9961', '+15304419961'],
    ['(530-441-9961)', '+15304419961'],
    ['530.441.9961', '+15304419961'],
    ['530/441/9961', '+15304419961'],
    ['530 441 9961', '+15304419961'],
    ["530'441'9961", '+15304419961'],
    ['530‘441’9961', '+15304419961'],
    ['530,441,9961', '+15304419961'],
    ['15304419961', '+15304419961'],
    ['+15304419961', '+15304419961'],
    ['530-441-9961 ext. 123', '+15304419961'],
    ['Tel: +44 7911 123456', '+447911123456'],
    ['Main office ＋1 (530) 441–9961', '+15304419961'],
    ['+447911123456', '+447911123456'],
  ])('normalizes %s', (input, expected) => {
    expect(normalizeDialablePhoneNumber(input)).toBe(expected);
  });

  it('extracts the phone number from pasted business listing text', () => {
    const pasted = `Services: Jiu-Jitsu, Adult Classes, BJJ, Brazilian Jiu
1215 Colusa Ave Unit Q, Yuba City, CA 95991, United States
Map of Ground-Up Brazilian Jiu-Jitsu Academy, LLC
+1 530-441-9961
Reviews
Reviews aren't verified`;

    expect(normalizeDialablePhoneNumber(pasted)).toBe('+15304419961');
  });

  it('extracts an incorrectly formatted phone number from noisy clipboard text', () => {
    const pasted = 'Call now!!! phone +1/530/441/9961, ask for front desk';

    expect(normalizeDialablePhoneNumber(pasted)).toBe('+15304419961');
  });

  it.each(['', '1215 Colusa Ave Yuba City CA 95991', '5551111111', '+0123'])(
    'rejects %s',
    (input) => {
      expect(normalizeDialablePhoneNumber(input)).toBeNull();
    },
  );
});
