import { useRef } from 'react';

/**
 * The telephone keypad. In `dial` mode a key adds to the number; in `tones`
 * mode (a connected call) it sends that key to the far end. Holding 0 types +,
 * as on a phone.
 */

const KEYS: Array<{ key: string; letters: string }> = [
  { key: '1', letters: '' },
  { key: '2', letters: 'ABC' },
  { key: '3', letters: 'DEF' },
  { key: '4', letters: 'GHI' },
  { key: '5', letters: 'JKL' },
  { key: '6', letters: 'MNO' },
  { key: '7', letters: 'PQRS' },
  { key: '8', letters: 'TUV' },
  { key: '9', letters: 'WXYZ' },
  { key: '*', letters: '' },
  { key: '0', letters: '+' },
  { key: '#', letters: '' },
];

const LONG_PRESS_MS = 550;

export interface DialPadProps {
  mode: 'dial' | 'tones';
  disabled?: boolean;
  onKey: (key: string) => void;
}

export function DialPad({ mode, disabled = false, onKey }: DialPadProps) {
  const pressTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const longPressed = useRef(false);

  function startZeroPress() {
    longPressed.current = false;
    if (mode !== 'dial') return;
    pressTimer.current = setTimeout(() => {
      longPressed.current = true;
      onKey('+');
    }, LONG_PRESS_MS);
  }

  function endZeroPress() {
    if (pressTimer.current) clearTimeout(pressTimer.current);
    pressTimer.current = null;
  }

  return (
    <div
      role="group"
      aria-label={mode === 'tones' ? 'Keypad: sends tones on the call' : 'Keypad'}
      className="grid grid-cols-3 gap-2 sm:gap-3"
    >
      {KEYS.map(({ key, letters }) => {
        const isZero = key === '0';
        const label =
          mode === 'tones'
            ? `Send tone ${key}`
            : `${key}${letters && !isZero ? ` ${letters}` : ''}`;
        return (
          <button
            key={key}
            type="button"
            disabled={disabled}
            aria-label={label}
            onPointerDown={isZero ? startZeroPress : undefined}
            onPointerUp={isZero ? endZeroPress : undefined}
            onPointerLeave={isZero ? endZeroPress : undefined}
            onClick={() => {
              if (isZero && longPressed.current) {
                longPressed.current = false;
                return;
              }
              onKey(key);
            }}
            className="flex h-14 flex-col items-center justify-center rounded-xl border border-slate-200 bg-white text-slate-900 shadow-sm transition-colors hover:bg-slate-50 active:bg-slate-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-slate-900 focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-40 sm:h-16"
          >
            <span className="text-2xl font-medium leading-none tabular-nums">{key}</span>
            <span
              aria-hidden
              className="mt-1 h-3 text-[10px] font-semibold uppercase leading-none tracking-[0.18em] text-slate-400"
            >
              {letters}
            </span>
          </button>
        );
      })}
    </div>
  );
}
