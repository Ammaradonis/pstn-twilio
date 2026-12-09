import type { DialingCountry } from '@pstn-twilio/shared';

/**
 * How a Dial page writes the numbers it dials.
 *
 * The shared Dial workspace was written for the Twilio page, whose lines are US
 * (+1) or UK (+44). The Magenta eSIM page dials Austria (+43), whose national
 * format drops the trunk zero in E.164 exactly as the UK one does — so the
 * country is a property of the line, not of the component, and every user-facing
 * string that names a number format comes from here.
 */
export type DialCountry = DialingCountry;

/** The numbering plan of a line: its ISO country, else the prefix of its number. */
export function dialCountryFor(
  callerId: string | null | undefined,
  lineCountry?: string | null,
): DialCountry {
  // The carrier's own answer is authoritative: it knows which plan a number is on,
  // a prefix only hints at it.
  if (lineCountry === 'US' || lineCountry === 'GB' || lineCountry === 'AT') return lineCountry;
  if (callerId?.startsWith('+44')) return 'GB';
  if (callerId?.startsWith('+43')) return 'AT';
  return 'US';
}

/**
 * True for the plans that write a national number with a trunk zero ("0664 1234567",
 * "020 7946 0018"). Such a number is valid while it is still being typed — a
 * ten-digit prefix can be part of an eleven-digit number — so the field keeps the
 * raw text instead of normalizing on every keystroke.
 */
export function keepsNationalFormat(country: DialCountry): boolean {
  return country !== 'US';
}

export interface DialCountryCopy {
  /** The input's placeholder, a number in this country's own format. */
  placeholder: string;
  /** Shown under the field when it holds something that cannot be dialled. */
  invalid: string;
  /** The error when a call is attempted with no usable number. */
  empty: string;
  /** The error when the clipboard holds no number in this plan's format. */
  pasteError: string;
  /** What the Paste button does on this line, when it is worth saying. */
  hint: string | null;
}

const COPY: Record<DialCountry, DialCountryCopy> = {
  US: {
    placeholder: '+1 530-441-9961',
    invalid: 'Enter a U.S. phone number such as +1 530-441-9961 or 530-441-9961.',
    empty: 'Enter a valid U.S. phone number, such as +1 530-441-9961.',
    pasteError: 'Clipboard does not contain a dialable phone number.',
    hint: null,
  },
  GB: {
    placeholder: '020 7946 0018',
    invalid: 'Enter a UK number such as 020 7946 0018 or 0161 496 0123.',
    empty: 'Enter a UK phone number, such as 020 7946 0018 or +44 20 7946 0018.',
    pasteError: 'Copy one complete UK phone number, or text containing just one phone number.',
    hint: 'UK dialing: paste a number to convert it to +44 and call immediately.',
  },
  AT: {
    placeholder: '0664 1234567',
    invalid: 'Enter an Austrian number such as 0664 1234567 or 01 531 13.',
    empty: 'Enter an Austrian phone number, such as 0664 1234567 or +43 664 1234567.',
    pasteError:
      'Copy one complete Austrian phone number, or text containing just one phone number.',
    hint: 'Austrian dialing: paste a number to convert it to +43 and call immediately.',
  },
};

export function dialCountryCopy(country: DialCountry): DialCountryCopy {
  return COPY[country];
}
