import {
  normalizeDialablePhoneNumber,
  type CallStatus,
  type CallStatusTag,
  type LastDialDto,
  type OutboundCallPreparationDto,
  type SheetsPortal,
} from '@pstn-twilio/shared';
import { useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';

import type { MakeCallOptions, UseVoiceDevice } from '../hooks/use-voice-device';
import { api, ApiError } from '../lib/api-client';
import {
  describeBrowserRecording,
  isBrowserRecordingSupported,
  isUploadSkipped,
  recordCallInBrowser,
  setUploadSkipped,
  useBrowserRecordingStatus,
} from '../lib/browser-recordings';
import type { RecordableCall } from '../lib/call-recorder';
import { dialCountryCopy, dialCountryFor, keepsNationalFormat } from '../lib/dial-country';
import type { DialHistorySource } from '../lib/dial-history';
import { formatClock, formatDate, formatPhone } from '../lib/format';
import { watchRecordingDownload } from '../lib/recording-downloads';

import { AiAgentPanel } from './ai-agent-panel';
import { CallQualityPanel, LastCallAudioPanel } from './call-quality';
import { DeepenSwitch } from './deepen-switch';
import { EmailFinderStatus } from './email-finder-status';
import { FbGroupsButton } from './fb-groups-button';
import { LiveCostPanel } from './live-cost-panel';
import { MetaAdFilterButton } from './meta-ad-filter-button';
import { MicrophonePicker } from './microphone-picker';
import { PersonalizeButton } from './personalize-button';
import { PhoneHunterSwitch } from './phone-hunter-switch';
import { postCallDraftKey, PostCallStatusPanel } from './post-call-status-panel';
import { SheetDialer } from './sheet-dialer';
import { SocialEnrichmentButton } from './social-enrichment-button';
import { readPersistedSpreadsheet, SpreadsheetPicker } from './spreadsheet-picker';
import { VoiceRecovery } from './voice-recovery';
import { WhatsAppPanel } from './whatsapp-panel';

const DIALPAD_KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '*', '0', '#', '+'] as const;
// Storage keys are '<prefix>.<name>'; Twilio's prefix is 'pstn-twilio', the keys it always had.
const RECORD_CALLS_STORAGE_SUFFIX = 'record-calls';
// Whether Twilio also records calls the browser records. On while browser
// recordings are being compared against Twilio's; turn it off once they hold up.
const TWILIO_BACKUP_STORAGE_KEY = 'pstn-twilio.twilio-backup';

// Calls were always recorded before these settings existed, so recording stays
// on until the user turns it off.
function readBooleanPreference(key: string, fallback = true): boolean {
  try {
    const stored = window.localStorage.getItem(key);
    return stored === null ? fallback : stored !== 'false';
  } catch {
    return fallback;
  }
}

function writeBooleanPreference(key: string, value: boolean): void {
  try {
    window.localStorage.setItem(key, String(value));
  } catch {
    // Not persisted; the toggle still applies to this page.
  }
}

// One status panel per outbound call, from the moment it starts until its
// statuses are pushed or it is dismissed. Kept in the browser so a reload (Chrome
// on Android discards background tabs) does not lose them.
const CALL_PANELS_STORAGE_SUFFIX = 'post-call.panels';

interface CallPanel {
  id: string;
  destinationE164: string;
  callerE164: string;
  /** null while the call is up. */
  endedAt: string | null;
}

function readPersistedCallPanels(prefix: string): CallPanel[] {
  try {
    const panels = JSON.parse(
      window.localStorage.getItem(`${prefix}.${CALL_PANELS_STORAGE_SUFFIX}`) ?? '[]',
    ) as CallPanel[];
    // A reload ends any call that was up, so it has ended by now.
    const now = new Date().toISOString();
    return panels.map((p) => ({ ...p, endedAt: p.endedAt ?? now }));
  } catch {
    return [];
  }
}

function writePersistedCallPanels(prefix: string, panels: CallPanel[]): void {
  try {
    window.localStorage.setItem(`${prefix}.${CALL_PANELS_STORAGE_SUFFIX}`, JSON.stringify(panels));
    // Every line keeps its own panels; a draft is stale only when no line holds its panel.
    const live = new Set<string>();
    for (let i = 0; i < window.localStorage.length; i++) {
      const key = window.localStorage.key(i);
      if (!key || !key.endsWith(`.${CALL_PANELS_STORAGE_SUFFIX}`)) continue;
      try {
        for (const p of JSON.parse(window.localStorage.getItem(key) ?? '[]') as CallPanel[])
          live.add(postCallDraftKey(p.id));
      } catch {
        // Unreadable list: it holds no draft we could keep.
      }
    }
    const stale: string[] = [];
    for (let i = 0; i < window.localStorage.length; i++) {
      const key = window.localStorage.key(i);
      if (key && key.startsWith(postCallDraftKey('')) && !live.has(key)) stale.push(key);
    }
    for (const key of stale) window.localStorage.removeItem(key);
  } catch {
    // Not persisted; the panels still work on this page.
  }
}

function isMissingLastDialEndpointError(err: unknown): boolean {
  return err instanceof ApiError && err.status === 404;
}

// The last number this browser dialled, for the Recall button. Kept here as
// well as in the call log so Recall is ready before any request has finished.
const LAST_DIALED_STORAGE_SUFFIX = 'last-dialed';

function readLastDialed(prefix: string): LastDialDto | null {
  try {
    const raw = window.localStorage.getItem(`${prefix}.${LAST_DIALED_STORAGE_SUFFIX}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<LastDialDto>;
    if (typeof parsed.destinationNumber !== 'string' || !parsed.destinationNumber) return null;
    return {
      callId: typeof parsed.callId === 'string' ? parsed.callId : '',
      destinationNumber: parsed.destinationNumber,
      lastDialedAt:
        typeof parsed.lastDialedAt === 'string' ? parsed.lastDialedAt : new Date().toISOString(),
    };
  } catch {
    return null;
  }
}

function writeLastDialed(prefix: string, lastDial: LastDialDto): void {
  try {
    window.localStorage.setItem(
      `${prefix}.${LAST_DIALED_STORAGE_SUFFIX}`,
      JSON.stringify(lastDial),
    );
  } catch {
    // Not persisted; Recall still works until the page is closed.
  }
}

function StatusPill({ label, ok, pending }: { label: string; ok: boolean; pending?: boolean }) {
  return (
    <span
      className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium ${
        ok
          ? 'bg-emerald-100 text-emerald-700'
          : pending
            ? 'bg-amber-100 text-amber-800'
            : 'bg-slate-100 text-slate-600'
      }`}
    >
      {label}
    </span>
  );
}

function formatDuration(seconds: number | null): string {
  if (seconds === null) return '—';
  const rounded = Math.round(seconds);
  if (rounded < 60) return `${rounded}s`;
  return `${Math.floor(rounded / 60)}m ${rounded % 60}s`;
}

// What the live state means to the person holding the phone. Twilio keeps the
// browser's leg unanswered until the callee picks up, so 'pending' and
// 'ringing' are both "their phone is ringing", not "still connecting".
const CONNECTION_LABELS: Record<string, string> = {
  idle: 'No call. Enter a number or press Next.',
  pending: 'Calling… their phone is ringing.',
  ringing: 'Ringing… waiting for an answer.',
  open: 'In call.',
  closed: 'Call ended.',
};

function describeConnectionState(state: string, labels?: Record<string, string>): string {
  return labels?.[state] ?? CONNECTION_LABELS[state] ?? `Call state: ${state}`;
}

/** The phone behind a Dial page: Twilio's voice runtime, or an adapter over a SIP softphone. */
export interface DialPhone {
  browserSupported: boolean;
  registered: boolean;
  reconnecting: boolean;
  ready: boolean;
  recoveryFailed: boolean;
  micPermission: string;
  requestMicPermission?: () => Promise<boolean>;
  active: boolean;
  canSendDigits: boolean;
  /** 'idle' | 'pending' | 'ringing' | 'open' | 'closed', as Twilio's runtime reports it. */
  connectionState: string;
  isMuted: boolean;
  wakeLockSupported?: boolean;
  wakeLockHeld?: boolean;
  error: string | null;
  callNotice: string | null;
  toggleMute: () => void;
  hangup: () => void;
  sendDigits: (digits: string) => void;
  /** Resolves to the call once it has started, or null when nothing was dialled. */
  makeCall: (lineId: string, destination: string, options?: MakeCallOptions) => Promise<unknown>;
}

/** The caller ID the page dials from. */
export interface DialLine {
  id: string | undefined;
  /** Null until the line has loaded; dialling stays off until then. */
  e164: string | null;
  country: string | null;
  loadError: boolean;
}

export interface DialProvider {
  key: 'twilio' | 'bulkvs' | 'signalwire' | 'voipms' | 'telnyx' | 'magenta';
  /** Carrier name, e.g. "Twilio". */
  name: string;
  /** Prefix of this line's browser-storage keys. */
  storagePrefix: string;
  heading: string;
  description: string;
  /**
   * Twilio's runtime: switches on what only Twilio has here — recording in the browser to
   * R2 with the Twilio backup copy, voicemail drop, the microphone picker, the
   * reconnection panel and the call-quality panel.
   */
  twilio?: UseVoiceDevice;
  /** Recording on the call server (passed to the call as recordCall); absent = none. */
  serverRecording?: { hint: string };
  /** The carrier's own dialling policy: why it refuses this number, or null. */
  checkDestination?: (destinationE164: string) => string | null;
  history: DialHistorySource;
  /** Replaces the caller-ID line, e.g. a picker of this carrier's numbers. */
  lineSelector?: ReactNode;
  /** Panels under the readiness card, e.g. microphone and speaker pickers. */
  deviceExtras?: ReactNode;
  /** Notices under the header, e.g. "no emergency calls". */
  notices?: ReactNode;
  onReconnect?: () => void;
  /**
   * Replaces the "Device readiness" card for a line whose audio never reaches this
   * page: the Magenta eSIM page hands the call to the iPhone's Phone app, so WebRTC,
   * registration and microphone pills would describe a device that does not exist.
   */
  readinessPanel?: ReactNode;
  /**
   * Hides Mute and Hangup. Off for every browser softphone; on for a line this page
   * cannot control, where a Mute that mutes nothing and a Hangup that hangs up nothing
   * would be lies.
   */
  deviceControlsHidden?: boolean;
  /** Overrides what the live state says to the user, e.g. for a call placed elsewhere. */
  connectionLabels?: Record<string, string>;
  /** Told which statuses the post-call panel holds, e.g. to close a line's own record. */
  onCallStatuses?: (call: DialCallOutcome, tags: readonly CallStatusTag[]) => void;
}

/** What the post-call panel knows about the call whose sheet row it is writing. */
export interface DialCallOutcome {
  /** The panel's id, stable for the call's whole life. */
  id: string;
  destinationE164: string;
  /** ISO-8601 hangup time the panel writes into the sheet. */
  endedAt: string;
}

export function DialWorkspace({
  provider,
  line,
  voice,
  initialDestination,
}: {
  provider: DialProvider;
  line: DialLine;
  voice: DialPhone;
  /** A number to put in the field, e.g. from a "call back" link. Never dialled by itself. */
  initialDestination?: string;
}) {
  const numberId = line.id;
  const isTwilio = Boolean(provider.twilio);
  const storagePrefix = provider.storagePrefix;
  const [destination, setDestination] = useState(initialDestination ?? '');
  const selectedNumber = {
    data: line.e164 ? { phoneNumberE164: line.e164 } : undefined,
    isError: line.loadError,
  };
  const callerId = line.e164 ?? undefined;
  const dialingCountry = dialCountryFor(callerId, line.country);
  const countryCopy = dialCountryCopy(dialingCountry);
  // The national format keeps its trunk zero while it is being typed ("0664…").
  const nationalFormat = keepsNationalFormat(dialingCountry);
  const callInFlight = useRef(false);
  const clipboardInFlight = useRef(false);
  const [submitting, setSubmitting] = useState(false);
  const [pageError, setPageError] = useState<string | null>(null);
  const [sentTones, setSentTones] = useState('');
  const [repeatDialWarning, setRepeatDialWarning] = useState<LastDialDto | null>(null);
  // What the Recall button redials: the last number this line dialled, from
  // this browser at first and from the call log once it has loaded.
  const [lastDialed, setLastDialed] = useState<LastDialDto | null>(() =>
    readLastDialed(storagePrefix),
  );
  const recordCallsKey = `${storagePrefix}.${RECORD_CALLS_STORAGE_SUFFIX}`;
  const canRecord = isTwilio || Boolean(provider.serverRecording);
  // Twilio lines record by default, as they always have. The carrier lines never asked for
  // recordings before this page, so they start off until switched on.
  const [recordCall, setRecordCall] = useState<boolean>(() =>
    readBooleanPreference(recordCallsKey, isTwilio),
  );
  const [twilioBackup, setTwilioBackup] = useState<boolean>(() =>
    readBooleanPreference(TWILIO_BACKUP_STORAGE_KEY),
  );
  const [browserRecordingSupported] = useState(() => isTwilio && isBrowserRecordingSupported());
  const [activeCallRecorded, setActiveCallRecorded] = useState(false);
  const [activeCallBrowserRecorded, setActiveCallBrowserRecorded] = useState(false);
  const [activeCallTwilioRecorded, setActiveCallTwilioRecorded] = useState(false);
  const [backupBusy, setBackupBusy] = useState(false);
  const [backupError, setBackupError] = useState<string | null>(null);
  // "Drop voicemail": leaves the recorded message on the live call and ends it.
  const [dropBusy, setDropBusy] = useState(false);
  const [dropError, setDropError] = useState<string | null>(null);
  const [dropNotice, setDropNotice] = useState<string | null>(null);
  // "No R2": the call that is up, or between calls the next one, has its
  // recording deleted when it ends instead of uploaded. It switches back off
  // when the call ends, so a forgotten switch cannot delete a real call.
  const [noR2, setNoR2] = useState(isUploadSkipped);
  const noR2Ref = useRef(noR2);
  const activeCallRef = useRef<RecordableCall | null>(null);
  const latestRecording = useBrowserRecordingStatus();
  const browserRecording = latestRecording?.direction === 'outbound' ? latestRecording : null;

  // Google Sheets target for post-call status pushes, remembered across visits.
  // The list and the remembered tab belong to the page's Google account: the
  // /magenta job portal works the job-portal account, every other Dial page the
  // martial-arts one.
  const sheetPortal: SheetsPortal = provider.key === 'magenta' ? 'magenta' : 'default';
  const [spreadsheetId, setSpreadsheetId] = useState<string | null>(
    () => readPersistedSpreadsheet(sheetPortal).spreadsheetId,
  );
  const [sheetTitle, setSheetTitle] = useState<string | null>(
    () => readPersistedSpreadsheet(sheetPortal).sheetTitle,
  );
  // The outbound call in progress, and the status panels (see CallPanel).
  const outboundCallRef = useRef<Omit<CallPanel, 'endedAt'> | null>(null);
  const [callPanels, setCallPanels] = useState<CallPanel[]>(() =>
    readPersistedCallPanels(storagePrefix),
  );
  const unsavedPanels = useRef(new Set<string>());
  const trackUnsaved = useCallback((id: string, unsaved: boolean) => {
    if (unsaved) unsavedPanels.current.add(id);
    else unsavedPanels.current.delete(id);
  }, []);
  useEffect(() => writePersistedCallPanels(storagePrefix, callPanels), [storagePrefix, callPanels]);

  // Recorded on the Voicemail drop page (same query key). Twilio lines only.
  const voicemailMessage = useQuery({
    queryKey: ['voicemail-drop'],
    queryFn: api.voicemailDrop.get,
    staleTime: 30_000,
    enabled: isTwilio,
  });
  const history = provider.history;
  const outboundAnalytics = useQuery({
    queryKey: [...history.key, 'analytics', 30],
    queryFn: () => history.analytics(),
    enabled: Boolean(numberId),
    staleTime: 60_000,
    refetchInterval: 60_000,
    refetchOnWindowFocus: false,
  });
  // A partial or older analytics payload must not blank the page: the counters
  // are decoration, the dialler is not.
  const unsuccessfulByStatus: Partial<Record<CallStatus, number>> =
    outboundAnalytics.data?.statusCounts ?? {};
  // Recall works from this browser's copy first; the call log fills it in on a
  // fresh browser. One indexed read, and it never blocks the dialler.
  const lastDialedLookup = useQuery({
    queryKey: [...history.key, 'last-dialed'],
    queryFn: () => history.lastDialed(),
    enabled: Boolean(numberId),
    staleTime: 60_000,
    refetchOnWindowFocus: false,
    retry: false,
  });
  useEffect(() => {
    const fromLog = lastDialedLookup.data;
    if (!fromLog) return;
    setLastDialed((prev) => {
      if (
        prev &&
        new Date(prev.lastDialedAt).getTime() >= new Date(fromLog.lastDialedAt).getTime()
      ) {
        return prev;
      }
      writeLastDialed(storagePrefix, fromLog);
      return fromLog;
    });
  }, [lastDialedLookup.data, storagePrefix]);
  const inCallMode =
    voice.active ||
    voice.canSendDigits ||
    voice.connectionState === 'pending' ||
    voice.connectionState === 'ringing' ||
    voice.connectionState === 'open';
  const sendDtmfDigits = voice.sendDigits;

  function setDestinationFromInput(value: string) {
    // Keep partial national numbers intact: a valid ten-digit prefix can still be
    // part of an eleven-digit national number while the user is typing.
    setDestination(
      nationalFormat ? value.trim() : (normalizeDialablePhoneNumber(value) ?? value.trim()),
    );
  }

  function appendDestinationKey(key: (typeof DIALPAD_KEYS)[number]) {
    if (key === '+') {
      setDestination((prev) => {
        const trimmed = prev.trim();
        return trimmed.startsWith('+') ? trimmed : `+${trimmed}`;
      });
      return;
    }

    setDestination((prev) =>
      nationalFormat ? prev + key : (normalizeDialablePhoneNumber(prev + key) ?? prev + key),
    );
  }

  const sendDialpadTone = useCallback(
    (key: string) => {
      sendDtmfDigits(key);
      setSentTones((prev) => `${prev}${key}`.slice(-24));
    },
    [sendDtmfDigits],
  );

  function handleDialpadKey(key: (typeof DIALPAD_KEYS)[number]) {
    if (inCallMode) {
      if (key !== '+') {
        sendDialpadTone(key);
        setDestination((prev) => prev + key);
      }
      return;
    }

    appendDestinationKey(key);
  }

  useEffect(() => {
    if (inCallMode) {
      // An incoming call answered while "No R2" is on stays out of R2 too.
      if (noR2Ref.current) setUploadSkipped(true);
      setDropError(null);
      setDropNotice(null);
      return;
    }
    setSentTones('');
    setActiveCallRecorded(false);
    setActiveCallBrowserRecorded(false);
    setActiveCallTwilioRecorded(false);
    setBackupError(null);
    activeCallRef.current = null;
    // Only the switch: the call that just ended keeps its own setting.
    noR2Ref.current = false;
    setNoR2(false);
  }, [inCallMode]);

  // An outbound call opens its status panel as soon as it starts, so notes can
  // be taken during the call; the same panel gets the hangup time when it ends.
  // Earlier panels stay only while they hold work that has not been pushed.
  const wasInCallRef = useRef(false);
  useEffect(() => {
    if (inCallMode) {
      wasInCallRef.current = true;
      const call = outboundCallRef.current;
      if (call) {
        setCallPanels((prev) =>
          prev.some((p) => p.id === call.id)
            ? prev
            : [...prev.filter((p) => unsavedPanels.current.has(p.id)), { ...call, endedAt: null }],
        );
      }
      return;
    }
    if (!wasInCallRef.current) return;
    wasInCallRef.current = false;
    const call = outboundCallRef.current;
    outboundCallRef.current = null;
    if (call) {
      const endedAt = new Date().toISOString();
      setCallPanels((prev) => prev.map((p) => (p.id === call.id ? { ...p, endedAt } : p)));
    }
  }, [inCallMode]);

  function toggleRecordCall() {
    setRecordCall((prev) => {
      writeBooleanPreference(recordCallsKey, !prev);
      return !prev;
    });
  }

  function toggleTwilioBackup() {
    setTwilioBackup((prev) => {
      writeBooleanPreference(TWILIO_BACKUP_STORAGE_KEY, !prev);
      return !prev;
    });
  }

  function toggleNoR2() {
    const next = !noR2Ref.current;
    noR2Ref.current = next;
    setNoR2(next);
    setUploadSkipped(next);
  }

  // Has Twilio record the rest of the live call, e.g. once it is going well.
  async function backUpActiveCall() {
    const callSid = activeCallRef.current?.parameters?.CallSid;
    if (!callSid) {
      setBackupError('The call is still connecting. Try again in a moment.');
      return;
    }
    setBackupBusy(true);
    setBackupError(null);
    try {
      await api.recordings.startTwilioBackup(callSid);
      setActiveCallTwilioRecorded(true);
      setActiveCallRecorded(true);
    } catch (err) {
      setBackupError(err instanceof Error ? err.message : String(err));
    } finally {
      setBackupBusy(false);
    }
  }

  // Twilio takes the callee's side out of the call to play the message into
  // their voicemail, then hangs it up. This browser's side ends right away.
  async function dropVoicemail() {
    const callSid = activeCallRef.current?.parameters?.CallSid;
    if (!callSid) {
      setDropError('The call is still connecting. Try again in a moment.');
      return;
    }
    setDropBusy(true);
    setDropError(null);
    // Nothing more from this microphone reaches their voicemail.
    const muted = !voice.isMuted;
    if (muted) voice.toggleMute();
    try {
      const result = await api.voicemailDrop.drop(callSid);
      voice.hangup();
      setDropNotice(
        `Voicemail dropped: your ${formatClock(result.durationMs)} message is playing into their mailbox.`,
      );
    } catch (err) {
      // The call is still up, so the user can leave the message by voice.
      if (muted) voice.toggleMute();
      setDropError(err instanceof Error ? err.message : String(err));
    } finally {
      setDropBusy(false);
    }
  }

  useEffect(() => {
    if (!inCallMode) return;

    function handleKeyDown(event: KeyboardEvent) {
      if (event.altKey || event.ctrlKey || event.metaKey) return;
      if (!/^[0-9*#]$/.test(event.key)) return;
      event.preventDefault();
      sendDialpadTone(event.key);
      setDestination((prev) => prev + event.key);
    }

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [inCallMode, sendDialpadTone]);

  const normalizedDestination = useMemo(
    () => normalizeDialablePhoneNumber(destination, dialingCountry),
    [destination, dialingCountry],
  );
  // The carrier's own policy (emergency, premium, international…), shown before dialling.
  const refusal =
    normalizedDestination && provider.checkDestination
      ? provider.checkDestination(normalizedDestination)
      : null;
  const valid = normalizedDestination !== null && refusal === null;
  // The Twilio device connects when a call is placed. A carrier line must already be
  // registered, and its account allowed to call, before the page dials.
  const lineNotReady = !isTwilio && !voice.ready;

  async function placeCall(
    destinationNumber: string | null = normalizedDestination,
    opts: { skipRepeatWarning?: boolean } = {},
  ) {
    if (
      callInFlight.current ||
      inCallMode ||
      !selectedNumber.data ||
      voice.reconnecting ||
      voice.recoveryFailed
    )
      return;
    setPageError(null);
    if (!numberId) return;
    if (lineNotReady) {
      setPageError(voice.error ?? `${provider.name} is not ready to place calls yet.`);
      return;
    }
    if (!destinationNumber) {
      setPageError(countryCopy.empty);
      return;
    }
    const refused = provider.checkDestination?.(destinationNumber) ?? null;
    if (refused) {
      setPageError(refused);
      return;
    }
    if (voice.micPermission === 'denied') {
      setPageError(
        'Microphone permission was denied (31401). Please allow microphone permissions in your browser settings (click the lock or tune icon next to the address bar) and try again.',
      );
      return;
    }
    callInFlight.current = true;
    setSubmitting(true);
    try {
      if (voice.micPermission !== 'granted' && typeof voice.requestMicPermission === 'function') {
        const granted = await voice.requestMicPermission();
        if (!granted) return;
      }
      setDestination(destinationNumber);
      if (!opts.skipRepeatWarning) {
        let lastDial: LastDialDto | null = null;
        try {
          lastDial = await history.lastDial(destinationNumber);
        } catch (err) {
          if (!isMissingLastDialEndpointError(err)) throw err;
        }
        if (lastDial) {
          setRepeatDialWarning(lastDial);
          return;
        }
      }
      const prepared: { current: OutboundCallPreparationDto | null } = { current: null };
      outboundCallRef.current = {
        id: `call-${Date.now().toString(36)}`,
        destinationE164: destinationNumber,
        callerE164: selectedNumber.data.phoneNumberE164,
      };
      // The browser records for free; Twilio records too as a backup, or
      // instead when this browser cannot record. Not with "No R2" on: every
      // Twilio recording is archived to R2.
      const recordInBrowser = recordCall && browserRecordingSupported;
      // On other carriers this asks the call server to record (where it is allowed to).
      const recordOnTwilio = isTwilio
        ? recordCall && !noR2Ref.current && (twilioBackup || !browserRecordingSupported)
        : recordCall && Boolean(provider.serverRecording);
      const call = await voice.makeCall(numberId, destinationNumber, {
        recordCall: recordOnTwilio,
        onPrepared: (p) => {
          prepared.current = p;
        },
      });
      if (!call) outboundCallRef.current = null;
      activeCallRef.current = call as RecordableCall | null;
      if (call && !isTwilio) setActiveCallRecorded(recordOnTwilio);
      if (call) {
        // Recall redials this number without asking the API first.
        const dialed: LastDialDto = {
          callId: '',
          destinationNumber,
          lastDialedAt: new Date().toISOString(),
        };
        setLastDialed(dialed);
        writeLastDialed(storagePrefix, dialed);
      }
      if (call && prepared.current) {
        const intent = prepared.current;
        const browserRecorded =
          recordInBrowser &&
          recordCallInBrowser(call as RecordableCall, {
            direction: 'outbound',
            counterpart: intent.destinationNumber,
            numberId,
            outboundIntentId: intent.outboundIntentId,
          });
        // "No R2" switched on before this call's recording was set up.
        if (browserRecorded && noR2Ref.current) setUploadSkipped(true);
        // An API that predates the setting omits recordCall and always records.
        const twilioRecorded = intent.recordCall !== false;
        setActiveCallRecorded(browserRecorded || twilioRecorded);
        setActiveCallBrowserRecorded(browserRecorded);
        setActiveCallTwilioRecorded(twilioRecorded);
        // The browser saves its own file; otherwise download Twilio's MP3.
        if (twilioRecorded && !browserRecorded) {
          watchRecordingDownload({
            outboundIntentId: intent.outboundIntentId,
            numberId,
            destination: intent.destinationNumber,
            intentExpiresAt: intent.expiresAt,
          });
        }
      }
    } catch (err) {
      if (!wasInCallRef.current) outboundCallRef.current = null;
      setPageError(err instanceof Error ? err.message : String(err));
    } finally {
      callInFlight.current = false;
      setSubmitting(false);
    }
  }

  async function handleCall() {
    await placeCall();
  }

  /**
   * Recall: dial the number that was dialled last, with no lookup in between —
   * the caller already decided this call is wanted, so no repeat-call warning.
   */
  async function handleRecall() {
    if (!lastDialed) return;
    await placeCall(lastDialed.destinationNumber, { skipRepeatWarning: true });
  }

  // The sheet dialer's Next during a call: hang up, then call the next row as
  // soon as the line is free (the effect below).
  const pendingSheetDial = useRef<string | null>(null);
  function dialFromSheet(e164: string) {
    if (inCallMode) {
      pendingSheetDial.current = e164;
      voice.hangup();
      return;
    }
    setDestination(e164);
    // Next names the row, so the number has been chosen deliberately: asking
    // "you called this before?" would stop a run of calls on every revisit.
    void placeCall(e164, { skipRepeatWarning: true });
  }
  useEffect(() => {
    if (inCallMode || !pendingSheetDial.current) return;
    const next = pendingSheetDial.current;
    pendingSheetDial.current = null;
    setDestination(next);
    void placeCall(next, { skipRepeatWarning: true });
    // placeCall is recreated every render; only the end of the call matters here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inCallMode]);

  async function handlePasteAndCall() {
    if (clipboardInFlight.current || callInFlight.current || inCallMode || !selectedNumber.data)
      return;
    setPageError(null);
    if (!navigator.clipboard?.readText) {
      setPageError('Clipboard access is unavailable in this browser.');
      return;
    }

    clipboardInFlight.current = true;
    setSubmitting(true);
    try {
      const pasted = await navigator.clipboard.readText();
      const normalized = normalizeDialablePhoneNumber(pasted, dialingCountry);
      if (!normalized) {
        setPageError(countryCopy.pasteError);
        return;
      }
      setDestination(normalized);
      await placeCall(normalized, { skipRepeatWarning: nationalFormat });
    } catch (err) {
      setPageError(err instanceof Error ? err.message : String(err));
    } finally {
      clipboardInFlight.current = false;
      setSubmitting(false);
    }
  }

  async function confirmRepeatDial() {
    if (!repeatDialWarning) return;
    const destinationNumber = repeatDialWarning.destinationNumber;
    setRepeatDialWarning(null);
    await placeCall(destinationNumber, { skipRepeatWarning: true });
  }

  function cancelRepeatDial() {
    setRepeatDialWarning(null);
  }

  function handleHangup() {
    voice.hangup();
  }

  return (
    <section className="space-y-4">
      <header>
        <h1 className="text-2xl font-semibold">{provider.heading}</h1>
        <p className="mt-1 text-sm text-slate-600">{provider.description}</p>
      </header>
      {provider.notices}

      {provider.readinessPanel ?? (
        <div className="rounded border border-slate-200 bg-white p-4">
          <h2 className="text-sm font-semibold text-slate-700">Device readiness</h2>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <StatusPill
              label={voice.browserSupported ? 'WebRTC supported' : 'WebRTC unavailable'}
              ok={voice.browserSupported}
            />
            <StatusPill
              label={
                voice.registered
                  ? 'Registered'
                  : voice.reconnecting
                    ? 'Reconnecting…'
                    : 'Not registered'
              }
              ok={voice.registered}
              pending={voice.reconnecting}
            />
            {!voice.reconnecting && (
              <StatusPill
                label={
                  voice.recoveryFailed
                    ? 'Connection unavailable'
                    : voice.ready
                      ? 'Ready'
                      : 'Initializing…'
                }
                ok={voice.ready}
              />
            )}
            <StatusPill
              label={`Mic: ${voice.micPermission}`}
              ok={voice.micPermission === 'granted'}
            />
            {voice.active && voice.wakeLockSupported && (
              <StatusPill
                label={voice.wakeLockHeld ? 'Screen awake' : 'Keeping screen awake…'}
                ok={Boolean(voice.wakeLockHeld)}
                pending={!voice.wakeLockHeld}
              />
            )}
            {voice.micPermission !== 'granted' && voice.browserSupported && (
              <button
                type="button"
                onClick={() => void voice.requestMicPermission?.()}
                className="rounded border border-amber-300 bg-amber-50 px-2.5 py-0.5 text-xs font-medium text-amber-900 hover:bg-amber-100"
              >
                {voice.micPermission === 'denied'
                  ? 'Re-check Microphone Permission'
                  : 'Enable Microphone'}
              </button>
            )}
          </div>
          {voice.recoveryFailed && provider.onReconnect && (
            <button
              type="button"
              onClick={provider.onReconnect}
              className="mt-2 rounded border border-amber-300 bg-amber-50 px-2.5 py-0.5 text-xs font-medium text-amber-900 hover:bg-amber-100"
            >
              Reconnect
            </button>
          )}
          {provider.lineSelector ??
            (callerId && (
              <p className="mt-2 text-xs text-slate-500">
                Caller ID: <span className="font-mono">{callerId}</span>
              </p>
            ))}
        </div>
      )}

      {provider.twilio && <MicrophonePicker voice={provider.twilio} />}
      {provider.twilio && <VoiceRecovery voice={provider.twilio} />}
      {provider.deviceExtras}

      <div className="rounded border border-slate-200 bg-white p-4">
        <div className="flex items-baseline justify-between gap-3">
          <h2 className="text-sm font-semibold text-slate-700">Outbound performance</h2>
          <span className="text-xs text-slate-500">
            {outboundAnalytics.data ? history.windowLabel(outboundAnalytics.data) : 'Last 30 days'}
          </span>
        </div>
        {outboundAnalytics.isLoading && <p className="mt-2 text-sm text-slate-500">Loading…</p>}
        {outboundAnalytics.isError && (
          <p className="mt-2 text-sm text-amber-800">
            Outbound performance is unavailable right now.
          </p>
        )}
        {outboundAnalytics.data && (
          <div className="mt-3 grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
            <div className="rounded border border-slate-100 bg-slate-50 p-2.5">
              <p className="text-xs text-slate-500">Calls placed</p>
              <p className="mt-0.5 text-lg font-semibold text-slate-900">
                {outboundAnalytics.data.totalCalls}
              </p>
            </div>
            <div className="rounded border border-slate-100 bg-slate-50 p-2.5">
              <p className="text-xs text-slate-500">Answer rate</p>
              <p className="mt-0.5 text-lg font-semibold text-slate-900">
                {outboundAnalytics.data.answerRatePercent === null
                  ? '—'
                  : `${outboundAnalytics.data.answerRatePercent}%`}
              </p>
              <p className="text-xs text-slate-500">
                {outboundAnalytics.data.answeredCalls} answered
              </p>
            </div>
            <div className="rounded border border-slate-100 bg-slate-50 p-2.5">
              <p className="text-xs text-slate-500">Average duration</p>
              <p className="mt-0.5 text-lg font-semibold text-slate-900">
                {formatDuration(outboundAnalytics.data.averageDurationSeconds)}
              </p>
            </div>
            <div className="rounded border border-slate-100 bg-slate-50 p-2.5">
              <p className="text-xs text-slate-500">Unsuccessful</p>
              <p className="mt-0.5 text-lg font-semibold text-slate-900">
                {outboundAnalytics.data.unsuccessfulCalls}
              </p>
              <p className="text-xs text-slate-500">
                {unsuccessfulByStatus.NO_ANSWER ?? 0} no answer · {unsuccessfulByStatus.BUSY ?? 0}{' '}
                busy
              </p>
            </div>
          </div>
        )}
      </div>

      {!voice.browserSupported && (
        <div className="rounded border border-amber-300 bg-amber-50 p-3 text-sm text-amber-800">
          Your browser does not support WebRTC. Use the latest Chrome, Edge, or Firefox.
        </div>
      )}
      {voice.micPermission === 'denied' && (
        <div className="rounded border border-rose-300 bg-rose-50 p-3 text-sm text-rose-800">
          <p className="font-semibold">
            Microphone access is blocked{isTwilio ? ' (Twilio 31401)' : ''}
          </p>
          <p className="mt-1 text-xs">
            The browser or user denied permissions to the microphone. To fix this:
          </p>
          <ol className="mt-1 list-decimal list-inside space-y-0.5 text-xs">
            <li>Click the lock or site settings icon in your browser address bar.</li>
            <li>
              Change the <strong>Microphone</strong> permission from Block to <strong>Allow</strong>
              .
            </li>
            <li>
              Click <strong>Re-check Microphone Permission</strong> above or refresh the page.
            </li>
          </ol>
        </div>
      )}
      {(pageError || voice.error) && voice.micPermission !== 'denied' && (
        <div className="rounded border border-rose-300 bg-rose-50 p-3 text-sm text-rose-800">
          {pageError ?? voice.error}
        </div>
      )}
      {selectedNumber.isError && (
        <p role="alert">Could not load this phone number. Refresh before dialing.</p>
      )}
      {voice.callNotice && (
        <p
          role="status"
          className="rounded border border-slate-200 bg-white p-3 text-sm text-slate-700"
        >
          {voice.callNotice}
        </p>
      )}

      <SheetDialer
        spreadsheetId={spreadsheetId}
        sheetTitle={sheetTitle}
        dialingCountry={dialingCountry}
        canDial={
          Boolean(selectedNumber.data) &&
          !submitting &&
          !voice.reconnecting &&
          !voice.recoveryFailed &&
          voice.micPermission !== 'denied'
        }
        inCall={inCallMode}
        onDial={dialFromSheet}
      />

      <div className="rounded border border-slate-200 bg-white p-4">
        <div className="flex items-end justify-between gap-2">
          <label htmlFor="destination-number" className="text-sm text-slate-700">
            Destination (E.164)
          </label>
          {/* Never locked: a call often turns out to be a voicemail only once it is up. */}
          <button
            type="button"
            aria-pressed={noR2}
            onClick={toggleNoR2}
            disabled={!isTwilio}
            title={
              !isTwilio
                ? 'No R2 applies to Twilio call recordings, which are kept in R2.'
                : noR2
                  ? "On: this call's recording is deleted when it ends instead of going to R2"
                  : "Keep this call's recording out of R2"
            }
            className={`rounded border px-3 py-1.5 text-sm font-medium transition-colors ${
              noR2
                ? 'border-amber-600 bg-amber-400 text-amber-950 hover:bg-amber-300'
                : 'border-slate-300 hover:bg-slate-50'
            } disabled:cursor-not-allowed disabled:opacity-60`}
          >
            No R2
          </button>
        </div>
        <div className="mt-1 flex gap-2">
          <input
            id="destination-number"
            value={destination}
            onChange={(e) => setDestinationFromInput(e.target.value)}
            onPaste={(e) => {
              e.preventDefault();
              if (inCallMode || submitting || !selectedNumber.data) return;
              const normalized = normalizeDialablePhoneNumber(
                e.clipboardData.getData('text'),
                dialingCountry,
              );
              if (!normalized) {
                setPageError('Pasted text does not contain a dialable phone number.');
                return;
              }
              setPageError(null);
              setDestination(normalized);
              if (nationalFormat) void placeCall(normalized, { skipRepeatWarning: true });
            }}
            placeholder={countryCopy.placeholder}
            inputMode="tel"
            readOnly={inCallMode}
            className="min-w-0 flex-1 rounded border border-slate-300 px-2 py-1 font-mono text-sm focus:border-slate-500 focus:outline-none read-only:bg-slate-50"
          />
          <button
            type="button"
            onClick={handlePasteAndCall}
            disabled={
              !selectedNumber.data ||
              submitting ||
              inCallMode ||
              voice.micPermission === 'denied' ||
              voice.reconnecting ||
              voice.recoveryFailed
            }
            title="Paste a phone number from the clipboard and call it"
            className="rounded border border-slate-300 px-3 py-1.5 text-sm font-medium hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-60"
          >
            Paste
          </button>
          <button
            type="button"
            onClick={() => void handleRecall()}
            disabled={
              !lastDialed ||
              !selectedNumber.data ||
              submitting ||
              inCallMode ||
              voice.micPermission === 'denied' ||
              voice.reconnecting ||
              voice.recoveryFailed
            }
            aria-label={
              lastDialed ? `Recall ${formatPhone(lastDialed.destinationNumber)}` : 'Recall'
            }
            title={
              lastDialed
                ? `Call ${formatPhone(lastDialed.destinationNumber)} again — the last number dialled`
                : 'Dials the last number this line called'
            }
            className="rounded border border-emerald-300 bg-emerald-50 px-3 py-1.5 text-sm font-semibold text-emerald-900 hover:bg-emerald-100 disabled:cursor-not-allowed disabled:opacity-60"
          >
            Recall
          </button>
        </div>
        {lastDialed && (
          <p className="mt-2 text-xs text-slate-500">
            Recall dials{' '}
            <span className="font-mono">{formatPhone(lastDialed.destinationNumber)}</span>, the last
            number this line called.
          </p>
        )}
        {countryCopy.hint && <p className="mt-2 text-xs text-slate-500">{countryCopy.hint}</p>}
        {destination.length > 0 && !valid && (
          <p className="mt-1 text-xs text-rose-700">{refusal ? refusal : countryCopy.invalid}</p>
        )}

        <div className="mt-3 grid grid-cols-3 gap-2">
          {DIALPAD_KEYS.map((d) => (
            <button
              key={d}
              type="button"
              onClick={() => handleDialpadKey(d)}
              disabled={inCallMode && d === '+'}
              className={`rounded border border-slate-200 px-3 py-2 text-base hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50 ${
                d === '+' ? 'col-start-2' : ''
              }`}
            >
              {d}
            </button>
          ))}
        </div>
        {sentTones && (
          <p className="mt-2 text-xs text-slate-500">
            Tones: <span className="font-mono">{sentTones}</span>
          </p>
        )}

        <div className="mt-4 rounded border border-slate-200 px-3 py-2">
          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0">
              <p id="record-call-label" className="text-sm font-medium text-slate-800">
                Record call
                {inCallMode && activeCallRecorded && (
                  <span className="ml-2 inline-flex items-center gap-1 rounded-full bg-rose-100 px-2 py-0.5 text-xs font-medium text-rose-700">
                    <span
                      className="h-1.5 w-1.5 animate-pulse rounded-full bg-rose-600"
                      aria-hidden="true"
                    />
                    Recording
                  </span>
                )}
              </p>
              <p id="record-call-hint" className="text-xs text-slate-500">
                {!isTwilio
                  ? !canRecord
                    ? `Calls on ${provider.name} are not recorded.`
                    : inCallMode
                      ? activeCallRecorded
                        ? provider.serverRecording!.hint
                        : 'Changes apply to your next call.'
                      : recordCall
                        ? provider.serverRecording!.hint
                        : 'The call will not be recorded.'
                  : inCallMode
                    ? activeCallRecorded
                      ? activeCallBrowserRecorded
                        ? noR2
                          ? 'Recording in this browser. No R2 is on, so the recording is deleted when the call ends.'
                          : 'Recording in this browser. If the call reaches 90 seconds, the file downloads when it ends.'
                        : noR2
                          ? 'Twilio is recording this call. No R2 does not stop its copy going to R2.'
                          : 'The MP3 downloads automatically after the call ends.'
                      : 'Changes apply to your next call.'
                    : !recordCall
                      ? 'The call will not be recorded.'
                      : noR2
                        ? browserRecordingSupported
                          ? "No R2 is on: the next call's recording is deleted when it ends."
                          : 'No R2 is on: the next call is not recorded.'
                        : browserRecordingSupported
                          ? 'Recorded in this browser for free. Calls of 90 seconds or more download when they end and are added to the call log; shorter ones are deleted.'
                          : 'The call is recorded and the MP3 downloads automatically when it ends.'}
              </p>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={recordCall && canRecord}
              aria-labelledby="record-call-label"
              aria-describedby="record-call-hint"
              onClick={toggleRecordCall}
              disabled={inCallMode || submitting || !canRecord}
              className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-slate-500 focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-60 ${
                recordCall && canRecord ? 'bg-rose-600' : 'bg-slate-300'
              }`}
            >
              <span
                aria-hidden="true"
                className={`inline-block h-5 w-5 rounded-full bg-white shadow transition-transform ${
                  recordCall && canRecord ? 'translate-x-5' : 'translate-x-0.5'
                }`}
              />
            </button>
          </div>

          {recordCall && browserRecordingSupported && (
            <div className="mt-2 flex items-center justify-between gap-3 border-t border-slate-100 pt-2">
              <div className="min-w-0">
                <p id="twilio-backup-label" className="text-sm text-slate-800">
                  Twilio backup copy
                </p>
                <p id="twilio-backup-hint" className="text-xs text-slate-500">
                  {inCallMode
                    ? activeCallTwilioRecorded
                      ? noR2
                        ? 'Twilio is also recording this call. No R2 does not stop its copy going to R2.'
                        : 'Twilio is also recording this call.'
                      : noR2
                        ? 'Turn off No R2 to back this call up on Twilio.'
                        : 'Have Twilio record the rest of this call ($0.0025/min).'
                    : twilioBackup
                      ? noR2
                        ? 'Not for the next call: No R2 is on.'
                        : 'Twilio also records each call ($0.0025/min) while browser recordings prove reliable.'
                      : 'Off. During a call you can still back it up on Twilio.'}
                </p>
              </div>
              {inCallMode ? (
                activeCallTwilioRecorded ? (
                  <span className="shrink-0 rounded-full bg-slate-100 px-2 py-0.5 text-xs font-medium text-slate-700">
                    On
                  </span>
                ) : (
                  <button
                    type="button"
                    onClick={() => void backUpActiveCall()}
                    disabled={backupBusy || voice.connectionState !== 'open' || noR2}
                    className="shrink-0 rounded border border-slate-300 px-2 py-1 text-xs font-medium hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-60"
                  >
                    {backupBusy ? 'Starting…' : 'Back up this call'}
                  </button>
                )
              ) : (
                <button
                  type="button"
                  role="switch"
                  aria-checked={twilioBackup}
                  aria-labelledby="twilio-backup-label"
                  aria-describedby="twilio-backup-hint"
                  onClick={toggleTwilioBackup}
                  disabled={submitting}
                  className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-slate-500 focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-60 ${
                    twilioBackup ? 'bg-slate-700' : 'bg-slate-300'
                  }`}
                >
                  <span
                    aria-hidden="true"
                    className={`inline-block h-4 w-4 rounded-full bg-white shadow transition-transform ${
                      twilioBackup ? 'translate-x-4' : 'translate-x-0.5'
                    }`}
                  />
                </button>
              )}
            </div>
          )}
          {backupError && <p className="mt-1 text-xs text-rose-700">{backupError}</p>}
          {browserRecording && (
            <p
              role="status"
              className={`mt-2 break-words text-xs ${
                browserRecording.state === 'failed'
                  ? 'text-rose-700'
                  : browserRecording.state === 'waiting'
                    ? 'text-amber-700'
                    : 'text-slate-600'
              }`}
            >
              {describeBrowserRecording(browserRecording)}
            </p>
          )}
        </div>

        <div className="mt-4 flex flex-wrap gap-2">
          <button
            onClick={handleCall}
            disabled={
              !selectedNumber.data ||
              voice.reconnecting ||
              voice.recoveryFailed ||
              lineNotReady ||
              !valid ||
              submitting ||
              inCallMode ||
              voice.micPermission === 'denied'
            }
            className="rounded bg-emerald-600 px-3 py-1.5 text-sm font-semibold text-white hover:bg-emerald-700 disabled:cursor-not-allowed disabled:opacity-60"
          >
            {inCallMode ? 'In call' : submitting ? 'Calling…' : 'Call'}
          </button>
          {!provider.deviceControlsHidden && (
            <>
              <button
                onClick={() => voice.toggleMute()}
                disabled={!inCallMode}
                className="rounded border border-slate-300 px-3 py-1.5 text-sm disabled:opacity-60"
              >
                {voice.isMuted ? 'Unmute' : 'Mute'}
              </button>
              <button
                onClick={handleHangup}
                disabled={!inCallMode}
                className="rounded bg-rose-600 px-3 py-1.5 text-sm font-semibold text-white hover:bg-rose-700 disabled:opacity-60"
              >
                Hangup
              </button>
            </>
          )}
          {/* Outbound calls only: activeCallRef holds the call this page placed. */}
          <button
            type="button"
            onClick={() => void dropVoicemail()}
            disabled={
              !isTwilio ||
              !inCallMode ||
              voice.connectionState !== 'open' ||
              !activeCallRef.current ||
              !voicemailMessage.data ||
              dropBusy
            }
            title={
              !isTwilio
                ? `Voicemail drop plays a recorded message through Twilio; it is not available on ${provider.name} yet.`
                : voicemailMessage.data
                  ? `Plays your ${formatClock(voicemailMessage.data.durationMs)} message into their voicemail and ends the call. Press it after the beep.`
                  : 'Record your message on the Voicemail drop page first'
            }
            className="rounded bg-violet-600 px-3 py-1.5 text-sm font-semibold text-white hover:bg-violet-700 disabled:opacity-60"
          >
            {dropBusy ? 'Dropping…' : 'Drop voicemail'}
          </button>
          <button
            onClick={() => setDestination('')}
            disabled={destination.length === 0 || inCallMode}
            className="ml-auto rounded border border-slate-300 px-3 py-1.5 text-sm disabled:opacity-60"
          >
            Clear
          </button>
        </div>

        {dropError && (
          <p role="alert" className="mt-2 text-sm text-rose-700">
            {dropError}
          </p>
        )}
        {dropNotice && (
          <p role="status" className="mt-2 text-sm text-violet-800">
            {dropNotice}
          </p>
        )}
        {isTwilio && voicemailMessage.isSuccess && !voicemailMessage.data && (
          <p className="mt-2 text-xs text-slate-500">
            Drop voicemail needs a recorded message.{' '}
            <Link to="/voicemail-drop" className="underline">
              Record it
            </Link>
          </p>
        )}

        <p className="mt-3 text-xs text-slate-500" role="status">
          {describeConnectionState(voice.connectionState, provider.connectionLabels)}
          <span className="ml-1 font-mono text-slate-400">({voice.connectionState})</span>
        </p>
        {provider.twilio && inCallMode && (
          <CallQualityPanel
            quality={provider.twilio.callQuality}
            warnings={provider.twilio.qualityWarnings}
          />
        )}
        {provider.twilio && !inCallMode && provider.twilio.lastCallAudio && (
          <LastCallAudioPanel summary={provider.twilio.lastCallAudio} />
        )}
      </div>

      {[...callPanels].reverse().map((panel) => (
        <PostCallStatusPanel
          key={panel.id}
          callId={panel.id}
          destinationE164={panel.destinationE164}
          callerE164={panel.callerE164}
          callEndedAt={panel.endedAt}
          spreadsheetId={spreadsheetId}
          sheetTitle={sheetTitle}
          onStatusesChange={
            provider.onCallStatuses
              ? (tags) =>
                  provider.onCallStatuses?.(
                    {
                      id: panel.id,
                      destinationE164: panel.destinationE164,
                      endedAt: panel.endedAt ?? '',
                    },
                    tags,
                  )
              : undefined
          }
          onUnsavedChange={trackUnsaved}
          onDismiss={() => {
            unsavedPanels.current.delete(panel.id);
            setCallPanels((prev) => prev.filter((p) => p.id !== panel.id));
          }}
        />
      ))}

      <div className="space-y-2 rounded border border-slate-200 bg-white p-4">
        <h2 className="text-sm font-semibold text-slate-700">Sheet target</h2>
        <p className="text-xs text-slate-500">
          The spreadsheet and tab you are calling from. After each call, the status goes to the row
          whose phoneNumber matches the number you dialled.
        </p>
        <SpreadsheetPicker
          spreadsheetId={spreadsheetId}
          sheetTitle={sheetTitle}
          portal={sheetPortal}
          onSpreadsheetChange={(id) => {
            setSpreadsheetId(id);
            setSheetTitle(null);
          }}
          onSheetTitleChange={setSheetTitle}
        />
        {spreadsheetId && sheetTitle && (
          <EmailFinderStatus
            key={`${spreadsheetId}:${sheetTitle}`}
            spreadsheetId={spreadsheetId}
            sheetTitle={sheetTitle}
          />
        )}
        {spreadsheetId && sheetTitle && (
          <PhoneHunterSwitch
            key={`phones:${spreadsheetId}:${sheetTitle}`}
            spreadsheetId={spreadsheetId}
            sheetTitle={sheetTitle}
          />
        )}
        {spreadsheetId && sheetTitle && (
          <DeepenSwitch
            key={`deepen:${spreadsheetId}:${sheetTitle}`}
            spreadsheetId={spreadsheetId}
            sheetTitle={sheetTitle}
          />
        )}
        {spreadsheetId && sheetTitle && (
          <SocialEnrichmentButton
            key={`enrich:${spreadsheetId}:${sheetTitle}`}
            spreadsheetId={spreadsheetId}
            sheetTitle={sheetTitle}
          />
        )}
        {spreadsheetId && sheetTitle && (
          <PersonalizeButton
            key={`personalize:${spreadsheetId}:${sheetTitle}`}
            spreadsheetId={spreadsheetId}
            sheetTitle={sheetTitle}
          />
        )}
        {spreadsheetId && sheetTitle && (
          <WhatsAppPanel
            key={`whatsapp:${spreadsheetId}:${sheetTitle}`}
            spreadsheetId={spreadsheetId}
            sheetTitle={sheetTitle}
          />
        )}
        {spreadsheetId && sheetTitle && (
          <MetaAdFilterButton
            key={`meta-ads:${spreadsheetId}:${sheetTitle}`}
            spreadsheetId={spreadsheetId}
            sheetTitle={sheetTitle}
          />
        )}
        {/* Not tied to the selected tab: the searches come from both workbooks. */}
        <FbGroupsButton />
      </div>

      <AiAgentPanel destination={normalizedDestination} />

      {/* The very bottom: what this carrier holds and charges, live. */}
      <LiveCostPanel
        softphone={provider.key}
        callActive={inCallMode}
        callOpen={voice.connectionState === 'open'}
        destination={normalizedDestination}
        from={line.e164}
      />

      {repeatDialWarning && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4">
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="repeat-dial-title"
            className="w-full max-w-md rounded border border-amber-300 bg-white p-4 shadow-lg"
          >
            <h2 id="repeat-dial-title" className="text-base font-semibold text-slate-900">
              Warning: number dialed before
            </h2>
            <p className="mt-2 text-sm text-slate-700">
              You last dialed{' '}
              <span className="font-mono">{formatPhone(repeatDialWarning.destinationNumber)}</span>{' '}
              on <span className="font-medium">{formatDate(repeatDialWarning.lastDialedAt)}</span>.
              Do you want to call this number again?
            </p>
            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                onClick={cancelRepeatDial}
                disabled={submitting}
                className="rounded border border-slate-300 px-3 py-1.5 text-sm font-medium hover:bg-slate-50 disabled:opacity-60"
              >
                No
              </button>
              <button
                type="button"
                onClick={() => void confirmRepeatDial()}
                disabled={submitting}
                className="rounded bg-emerald-600 px-3 py-1.5 text-sm font-semibold text-white hover:bg-emerald-700 disabled:opacity-60"
              >
                Yes
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
