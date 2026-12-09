/**
 * The Magenta line itself: one number, the one on the eSIM.
 *
 * It is not hardcoded in this repository, which is public: the number lives in the
 * browser that enters it once (Settings), with an optional build-time default
 * (`VITE_MAGENTA_NUMBER`, unset here) for a deployment that wants it pre-filled.
 */

import { normalizeDialablePhoneNumber } from '@pstn-twilio/shared';
import { useCallback, useState } from 'react';

export interface MagentaLine {
  /** E.164, e.g. "+436641234567"; null until the number has been entered. */
  e164: string | null;
  /** What the number is called in the UI, e.g. "Magenta eSIM". */
  label: string;
}

const LINE_STORAGE_KEY = 'magenta.line';
const DEFAULT_LABEL = 'Magenta eSIM';

function envDefaultNumber(): string {
  const raw = import.meta.env.VITE_MAGENTA_NUMBER;
  return typeof raw === 'string' ? raw : '';
}

const buildDefault: string | null = parseMagentaNumber(envDefaultNumber());

/**
 * A number typed by hand, in any Austrian format, as E.164 — or null when unusable.
 * The line must be an Austrian number: that is what the flat rate covers, and what
 * every message on the page says.
 */
export function parseMagentaNumber(value: string): string | null {
  const e164 = normalizeDialablePhoneNumber(value, 'AT');
  return e164 && e164.startsWith('+43') ? e164 : null;
}

export function readMagentaLine(): MagentaLine {
  try {
    const raw = window.localStorage.getItem(LINE_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<MagentaLine>;
      const e164 = typeof parsed.e164 === 'string' ? parseMagentaNumber(parsed.e164) : null;
      if (e164) {
        return {
          e164,
          label: typeof parsed.label === 'string' && parsed.label ? parsed.label : DEFAULT_LABEL,
        };
      }
    }
  } catch {
    /* storage unavailable or corrupt: fall through to the build default */
  }
  return { e164: buildDefault, label: DEFAULT_LABEL };
}

export function writeMagentaLine(e164: string | null, label = DEFAULT_LABEL): MagentaLine {
  const line: MagentaLine = { e164, label };
  try {
    if (e164) window.localStorage.setItem(LINE_STORAGE_KEY, JSON.stringify(line));
    else window.localStorage.removeItem(LINE_STORAGE_KEY);
  } catch {
    /* not persisted; the page still dials from it for this visit */
  }
  return line;
}

/** The line, and a setter that persists it. */
export function useMagentaLine(): {
  line: MagentaLine;
  save: (value: string) => { ok: true; e164: string } | { ok: false; error: string };
  clear: () => void;
} {
  const [line, setLine] = useState<MagentaLine>(readMagentaLine);

  const save = useCallback((value: string) => {
    const e164 = parseMagentaNumber(value);
    if (!e164) {
      return {
        ok: false as const,
        error:
          'Enter your Magenta number in Austrian or international format, e.g. 0664 1234567 or +43 664 1234567.',
      };
    }
    setLine(writeMagentaLine(e164));
    return { ok: true as const, e164 };
  }, []);

  const clear = useCallback(() => {
    setLine(writeMagentaLine(null));
  }, []);

  return { line, save, clear };
}
