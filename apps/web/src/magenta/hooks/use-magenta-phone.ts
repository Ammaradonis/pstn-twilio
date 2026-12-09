import type { CallStatusTag } from '@pstn-twilio/shared';
import { useCallback, useEffect, useRef, useState } from 'react';

import {
  appendCall,
  closeCall,
  estimateStatus,
  findLatestCall,
  MAX_ESTIMATE_SECONDS,
  readCall,
  removeCall,
  statusFromStatuses,
  updateCall,
  type MagentaCall,
} from '../lib/call-log';
import { isDialableTelTarget, launchTel } from '../lib/tel-link';

/**
 * The eSIM line's "phone" for the shared Dial page.
 *
 * `dial` hands the number to the phone app and starts a session. There is no audio to
 * watch, so the session ends when the user comes back to the page — the time away is
 * the length estimate — or when they say so themselves, which is what happens on a PC
 * where Phone Link took the call and this tab never left the foreground.
 */

const SESSION_STORAGE_KEY = 'magenta.session';
/** Under this, coming back is the call dialog, not the end of a call. */
const MIN_AWAY_MS = 1200;

export interface MagentaSession {
  /** Also the id of this call's record in the log. */
  id: string;
  destinationE164: string;
  callerE164: string;
  /** When the tel: link was handed over, in ms since the epoch. */
  dialedAt: number;
}

function readStoredSession(): MagentaSession | null {
  try {
    const raw = window.localStorage.getItem(SESSION_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<MagentaSession>;
    if (
      typeof parsed.id !== 'string' ||
      typeof parsed.destinationE164 !== 'string' ||
      typeof parsed.callerE164 !== 'string' ||
      typeof parsed.dialedAt !== 'number'
    ) {
      return null;
    }
    return {
      id: parsed.id,
      destinationE164: parsed.destinationE164,
      callerE164: parsed.callerE164,
      dialedAt: parsed.dialedAt,
    };
  } catch {
    return null;
  }
}

function writeStoredSession(session: MagentaSession | null): void {
  try {
    if (session) window.localStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(session));
    else window.localStorage.removeItem(SESSION_STORAGE_KEY);
  } catch {
    /* not persisted; the session still lives on this page */
  }
}

export interface UseMagentaPhone {
  /** The call the phone app is handling, or null. */
  session: MagentaSession | null;
  /** Seconds since the number was handed over, for the live strip. */
  awaySeconds: number;
  /** The record written when a session ended, so the page can refresh its history. */
  justEnded: MagentaCall | null;
  error: string | null;
  /** Hands the number to the phone app. False when nothing was dialled. */
  dial: (destinationE164: string, callerE164: string) => boolean;
  /** The user says the call is over (or the page saw them come back). */
  finish: () => void;
  /** The user says the call never happened: the record is dropped. */
  cancel: () => void;
  /** Records the post-call statuses against the call they belong to. */
  applyStatuses: (
    call: { destinationE164: string; endedAt: string },
    tags: readonly CallStatusTag[],
  ) => void;
  dismissJustEnded: () => void;
}

export function useMagentaPhone(): UseMagentaPhone {
  const [session, setSession] = useState<MagentaSession | null>(null);
  const [awaySeconds, setAwaySeconds] = useState(0);
  const [justEnded, setJustEnded] = useState<MagentaCall | null>(null);
  const [error, setError] = useState<string | null>(null);
  const sessionRef = useRef<MagentaSession | null>(null);
  const finishRef = useRef<() => void>(() => {});

  const endSession = useCallback(() => {
    const current = sessionRef.current;
    if (!current) return null;
    const endedAt = new Date();
    const elapsed = Math.max(0, Math.round((endedAt.getTime() - current.dialedAt) / 1000));
    const seconds = Math.min(MAX_ESTIMATE_SECONDS, elapsed);
    updateCall(current.id, {
      endedAt: endedAt.toISOString(),
      estimatedSeconds: seconds,
      status: estimateStatus(seconds),
      statusSource: 'estimate',
    });
    sessionRef.current = null;
    writeStoredSession(null);
    setSession(null);
    setAwaySeconds(0);
    const closed = readCall(current.id);
    setJustEnded(closed);
    return closed;
  }, []);

  finishRef.current = endSession;

  // A session in storage means this page was closed or reloaded with a call open: that
  // call is over by now, and the log entry it left needs its hangup time.
  useEffect(() => {
    const stored = readStoredSession();
    if (!stored) return;
    writeStoredSession(null);
    const closed = closeCall(stored.id);
    if (closed) setJustEnded(closed);
  }, []);

  // Coming back to the page: the call that took the user away is over. The call dialog
  // itself can fire a visibility change, hence the minimum time away.
  useEffect(() => {
    function handleReturn() {
      if (document.visibilityState === 'hidden') return;
      const current = sessionRef.current;
      if (!current) return;
      if (Date.now() - current.dialedAt < MIN_AWAY_MS) return;
      finishRef.current();
    }
    document.addEventListener('visibilitychange', handleReturn);
    window.addEventListener('focus', handleReturn);
    window.addEventListener('pageshow', handleReturn);
    return () => {
      document.removeEventListener('visibilitychange', handleReturn);
      window.removeEventListener('focus', handleReturn);
      window.removeEventListener('pageshow', handleReturn);
    };
  }, []);

  // The strip counts while the call is out, so the estimate is visible before the
  // user confirms it.
  useEffect(() => {
    if (!session) {
      setAwaySeconds(0);
      return;
    }
    const tick = () =>
      setAwaySeconds(
        Math.max(
          0,
          Math.min(MAX_ESTIMATE_SECONDS, Math.round((Date.now() - session.dialedAt) / 1000)),
        ),
      );
    tick();
    const timer = window.setInterval(tick, 1000);
    return () => window.clearInterval(timer);
  }, [session]);

  const dial = useCallback((destinationE164: string, callerE164: string) => {
    if (sessionRef.current) {
      setError('A call is already open. Finish it before dialling the next number.');
      return false;
    }
    if (!isDialableTelTarget(destinationE164)) {
      setError('That is not a complete number a tel: link can carry.');
      return false;
    }
    setError(null);
    setJustEnded(null);
    const dialedAt = Date.now();
    const next: MagentaSession = {
      id: `magenta-${dialedAt.toString(36)}`,
      destinationE164,
      callerE164,
      dialedAt,
    };
    appendCall({
      id: next.id,
      destinationE164,
      callerE164,
      dialedAt: new Date(dialedAt).toISOString(),
      endedAt: null,
      estimatedSeconds: 0,
      status: 'INITIATED',
      statusSource: 'estimate',
      statuses: [],
    });
    sessionRef.current = next;
    writeStoredSession(next);
    setSession(next);
    if (!launchTel(destinationE164)) {
      // Nothing to hand the number to: the page must not claim a call is out.
      sessionRef.current = null;
      writeStoredSession(null);
      removeCall(next.id);
      setSession(null);
      setError('This browser cannot open tel: links.');
      return false;
    }
    return true;
  }, []);

  const finish = useCallback(() => {
    endSession();
  }, [endSession]);

  const cancel = useCallback(() => {
    const current = sessionRef.current;
    if (!current) return;
    sessionRef.current = null;
    writeStoredSession(null);
    setSession(null);
    setAwaySeconds(0);
    removeCall(current.id);
    setJustEnded(null);
  }, []);

  const applyStatuses = useCallback(
    (call: { destinationE164: string; endedAt: string }, tags: readonly CallStatusTag[]) => {
      const entry = findLatestCall(call.destinationE164, call.endedAt);
      if (!entry) return;
      const status = statusFromStatuses(tags);
      updateCall(entry.id, {
        statuses: [...tags],
        ...(status ? { status, statusSource: 'statuses' as const } : {}),
      });
    },
    [],
  );

  const dismissJustEnded = useCallback(() => setJustEnded(null), []);

  return {
    session,
    awaySeconds,
    justEnded,
    error,
    dial,
    finish,
    cancel,
    applyStatuses,
    dismissJustEnded,
  };
}
