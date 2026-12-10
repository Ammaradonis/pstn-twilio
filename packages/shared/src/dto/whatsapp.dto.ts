// The WhatsApp dashboard: settings the user owns, one rolling run per tab, one
// thread per (sheet row, phone number), and the sequence preview.

import type { CallStatusTag } from '../types/call-status-tags';
import type { WhatsAppRunStatus, WhatsAppThreadStatus } from '../whatsapp';

/** What the dashboard lets the user change; the run snapshots it when it starts. */
export interface WhatsAppSettingsDto {
  /** Most DMs in a day (the user's time zone). */
  dailyLimit: number;
  /** Most DMs in any rolling hour. */
  hourlyLimit: number;
  /** Seconds between two DMs. */
  gapSeconds: number;
  /** Local hour the day's sending may start (0-23). */
  windowStart: number;
  /** Local hour sending stops (0-24). */
  windowEnd: number;
  /** The zone the window is read in. */
  timeZone: string;
  /** Off: a running run sends nothing until it is turned back on. */
  paused: boolean;
}

/** One number of one school, as the dashboard lists it. */
export interface WhatsAppThreadDto {
  id: string;
  /** The school, from the sheet row. */
  school: string;
  /** 1-based sheet row. */
  row: number;
  /**
   * The number in E.164 (+15127190123), and the wa.me link it becomes
   * (https://wa.me/15127190123 — no plus, which wa.me does not accept).
   */
  numberE164: string;
  link: string | null;
  /** Why the link cannot be sent, when it cannot. */
  linkProblem: string | null;
  /** phoneNumber (the row's own line) or morePhoneNumbers (another line). */
  kind: 'primary' | 'more';
  /** The tag whose sequence this thread is running. */
  tag: CallStatusTag;
  /** The last step sent (0 = none yet). */
  step: number;
  status: WhatsAppThreadStatus;
  /** The runner's own words for the last result. */
  note: string | null;
  /** When the last step went out. */
  sentAt: string | null;
  /** When the next step is due (null once the sequence is finished). */
  nextAt: string | null;
  /** How it was sent, when the runner says ("wa.me link", "send scheme"). */
  via: string | null;
  /** Times the phone tried and could not finish. */
  attempts: number;
}

export interface WhatsAppTotalsDto {
  /** Every number the run holds. */
  threads: number;
  /** Rows of the tab whose Status names a tag this run covers. */
  rows: number;
  queued: number;
  sent: number;
  replied: number;
  notOnWhatsApp: number;
  invalidNumber: number;
  held: number;
  failed: number;
  /** Threads whose 4 steps are all sent. */
  finished: number;
}

export interface WhatsAppDayDto {
  /** DMs the phone verified today (the user's time zone). */
  sent: number;
  limit: number;
  remaining: number;
  /** Sends in the last rolling hour, against the hourly limit. */
  lastHour: number;
  hourlyLimit: number;
  /** When the next DM may go out, and why it is waiting. */
  nextAt: string | null;
  waitReason: string | null;
}

export interface WhatsAppStatusDto {
  runId: string | null;
  status: WhatsAppRunStatus | null;
  /** The tags this run covers. */
  tags: CallStatusTag[];
  settings: WhatsAppSettingsDto;
  totals: WhatsAppTotalsDto;
  today: WhatsAppDayDto;
  /** Per-step counts: how many threads are on step 1, 2, 3, 4. */
  steps: { step: number; threads: number; nextAt: string | null }[];
  /** What the tab holds: rows with a tag, and the numbers on them. */
  coverage: {
    rows: number;
    rowsWithTag: number;
    numbers: number;
    primary: number;
    more: number;
    /** Rows with a tag but no usable number. */
    withoutNumber: number;
    /** Rows skipped because their Status names no tag with a sequence. */
    withoutTag: number;
    /** Numbers another row already holds: one chat each, never two. */
    duplicateNumbers?: number;
  };
  /** The last few threads that moved, newest first. */
  recent: WhatsAppThreadDto[];
  workerOnline: boolean;
  workerLastSeen: string | null;
  startedAt: string | null;
  updatedAt: string | null;
}

/** What the dashboard sends to start (or re-scan) a tab. */
export interface WhatsAppStartDto {
  spreadsheetId: string;
  sheetTitle: string;
  /** The tags to message. Empty = every tag that has a WhatsApp sequence. */
  tags?: CallStatusTag[];
  /** New limits to save and snapshot; omitted = the saved settings. */
  settings?: Partial<WhatsAppSettingsDto>;
}

/** One DM of a tag's sequence, as the dashboard previews it. */
export interface WhatsAppDmDto {
  step: number;
  body: string;
  chars: number;
  /** Hours after step 1 that this step is due. */
  afterHours: number;
  /** Variables this school cannot fill, so the preview says what is missing. */
  missing: string[];
}

export interface WhatsAppPreviewDto {
  tag: CallStatusTag;
  key: string;
  /** The school the preview was rendered for (the first row of the tab, or a chosen one). */
  school: string;
  /** True when the body was rendered from a real row; false for a bare sample. */
  personalised: boolean;
  messages: WhatsAppDmDto[];
  /** Anything wrong with the template itself (a link, a variable nobody fills). */
  problems: string[];
}

/** The worker's claim: everything the phone needs to send one DM. */
export interface WhatsAppClaimDto {
  id: string;
  leaseToken: string;
  /** E.164 of the recipient (for the log and the record). */
  numberE164: string;
  /** https://wa.me/<digits> — the click-to-chat link the phone opens. */
  link: string;
  /** The exact text to send (already personalised by the API). */
  body: string;
  /** Which step of its sequence this DM is. */
  step: number;
  school: string;
  tag: CallStatusTag;
}

export interface WhatsAppClaimResponseDto {
  threads: WhatsAppClaimDto[];
  /** Seconds the runner should wait before the first one (pacing, window, limit). */
  waitSeconds: number;
  /** Why it is waiting, in words for the worker log. */
  waitReason: string | null;
  /** False when the run cannot send now (paused, outside the window, daily limit). */
  sendable: boolean;
}

/** What the phone reports for one DM. */
export interface WhatsAppResultDto {
  id: string;
  leaseToken: string;
  status: WhatsAppThreadStatus;
  note?: string | null;
  /** "wa.me link" or "send scheme", when the runner opened the chat two ways. */
  via?: string | null;
}
