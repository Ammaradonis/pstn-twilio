import type { CallStatusTag } from '../types/call-status-tags';

/** One spreadsheet the Google account can open. */
export interface SheetsSpreadsheetDto {
  spreadsheetId: string;
  name: string;
}

/** One tab (sheet) inside a spreadsheet. */
export interface SheetTabDto {
  sheetId: number;
  title: string;
}

/** One row of a tab that has a phone number, for the Dial page's sheet dialer. */
export interface SheetDialRowDto {
  /** The row number Google Sheets shows (the header is row 1). */
  row: number;
  /** The school / business name, or "" when the tab has no name column. */
  name: string;
  /** The phone cell as written; it may list more than one number. */
  phone: string;
  /** The Status cell (what earlier calls pushed), or "". */
  status: string;
}

/**
 * The header the Phone Hunter writes into every sheet of "U.S. Conquest": the
 * numbers it finds beyond the one Google's Business Profile carries (up to
 * MORE_PHONE_NUMBERS_LIMIT per cell, comma-separated like the email column).
 */
export const MORE_PHONE_NUMBERS_HEADER = 'morePhoneNumbers';

/** How many numbers one morePhoneNumbers cell may hold. */
export const MORE_PHONE_NUMBERS_LIMIT = 10;

/** One tab of the "morePhoneNumbers" column sweep. */
export interface SheetsMorePhoneNumbersTabDto {
  sheetTitle: string;
  /** Column letter the header is in, or null when the tab has no data. */
  column: string | null;
  /** True when this call wrote the header; false when it was already there. */
  created: boolean;
  /** Why the tab was left alone, when it was. */
  skipped: string | null;
}

/** Result of adding morePhoneNumbers to every tab of "U.S. Conquest". */
export interface SheetsMorePhoneNumbersDto {
  spreadsheetId: string;
  spreadsheetName: string;
  tabs: SheetsMorePhoneNumbersTabDto[];
  /** Tabs whose header this call added. */
  created: number;
}

/** Every row of a tab that has a phone number, in sheet order. */
export interface SheetDialListDto {
  sheetTitle: string;
  /** Column letter of the phone column, or null when row 1 has none. */
  phoneColumn: string | null;
  rows: SheetDialRowDto[];
}

/** Sent from the Dial page after a call ends. */
export interface PushCallResultDto {
  spreadsheetId: string;
  sheetTitle: string;
  /** Tags in selection order (first = picks the follow-up email template). */
  orderedTags: CallStatusTag[];
  /** Custom explanation: written into the cell and available to the email. */
  customNote?: string;
  /** E.164 of the number that was dialled. */
  destinationE164: string;
  /** E.164 caller ID used for the call. */
  callerE164: string;
  /** ISO-8601 time the call ended (taken at hangup). */
  callEndedAt: string;
}

export type SheetsTimeZoneSource = 'uk' | 'at' | 'zip' | 'city' | 'state' | 'guess';

// MANUAL: no email, so the follow-up waits for the user to send it through the school's contact form.
export type SheetsEmailStatus =
  | 'NONE'
  | 'PENDING'
  | 'WAITING_RESEARCH'
  | 'FORM_PREPARING'
  | 'FORM_SENDING'
  | 'SENDING'
  | 'SENT'
  | 'FAILED'
  | 'CANCELLED'
  | 'MANUAL'
  // The lead wrote back, so the rest of the sequence was not sent.
  | 'REPLIED'
  // Every address of the lead hard-bounced, so the rest was not sent.
  | 'BOUNCED';

/** Response from the push endpoint. */
export interface SheetsStatusDto {
  spreadsheetId: string;
  sheetTitle: string;
  /** 1-based row that was written. */
  rowIndex: number;
  /** Other rows with the same phone number (not written). */
  duplicateRows: number[];
  /** Exact text written to the Status cell. */
  cellValue: string;
  /**
   * The personalised sentences the cell carries, built by the worker's profile
   * of the school (programmes, instructors, timetable) and the status chosen.
   */
  personalisation: string[];
  /** Why there are fewer than three sentences (usually: no profile yet). */
  personalisationNote: string | null;
  timeZone: string;
  timeZoneSource: SheetsTimeZoneSource;
  emailStatus: SheetsEmailStatus;
  emailTo: string | null;
  emailTemplate: string | null;
  emailDueAt: string | null;
  /** Why no email was scheduled, when emailStatus is NONE. */
  emailNote: string | null;
}

export interface SheetsConnectionStatusDto {
  // The "default" portal (the martial-arts account). Kept flat so every older
  // caller — the Dial page picker, the follow-up list — reads what it always did.
  connected: boolean;
  email: string | null;
  configured: boolean;
  /** API settings still to be set (e.g. GOOGLE_CLOUD_CLIENT_SECRET). */
  missing: string[];
  /** Which OAuth client the API is using: the magenta project, or the original. */
  client?: 'magenta' | 'default';
  /** The Google Cloud project behind `client`, so the switch is visible. */
  projectId?: string | null;
  /** The account that client is reserved for; a connect with another is refused. */
  expectedEmail?: string | null;
  /** Both connections, one per portal, in display order. */
  portals: SheetsPortalStatusDto[];
}

/**
 * The two Google accounts the app can hold, one each. A refresh token belongs to
 * the OAuth client that issued it, so a portal is both an account and a client.
 *
 *  - `default` — ammar.webalchemist@gmail.com (GOOGLE_CLOUD_CLIENT_*): the
 *    martial-arts workbooks, U.S. Conquest, the UK sheet, Calendar's sibling.
 *  - `magenta` — aalkheder94@gmail.com (GOOGLE_MAGENTA_*): the /magenta job
 *    portal, its workbook, the CV in its Drive and every job-application email.
 */
export type SheetsPortal = 'default' | 'magenta';

/** Both portals, in the order the Settings page shows them. */
export const SHEETS_PORTALS: readonly SheetsPortal[] = ['default', 'magenta'];

/** One portal's connection, as the Settings page shows it. */
export interface SheetsPortalStatusDto {
  portal: SheetsPortal;
  /** "Martial Arts" / "Job Portal": the work this account does. */
  label: string;
  /** What the account is for, one line for the Settings page. */
  purpose: string;
  /** The account this portal is reserved for, when the API pins one. */
  expectedEmail: string | null;
  /** The account actually connected, or null. */
  email: string | null;
  connected: boolean;
  /** True when this portal's OAuth client and keys are set on the API. */
  configured: boolean;
  /** Env vars still missing for this portal. */
  missing: string[];
  /** Google Cloud project behind this portal, for the "which client" question. */
  projectId: string | null;
}

export interface SheetsFollowUpDto {
  id: string;
  destinationE164: string;
  sheetTitle: string;
  rowIndex: number;
  emailTo: string | null;
  emailTemplate: string | null;
  emailStatus: SheetsEmailStatus;
  // Which of the sequence's 6 emails is next (or the last one, once finished).
  sequenceStep: number;
  emailDueAt: string | null;
  emailSentAt: string | null;
  emailError: string | null;
  contactFormUrl: string | null;
}

/** Result of checking the "U.S. Conquest" addresses against the time zone resolver. */
export interface SheetsTimeZoneCheckDto {
  tabs: number;
  addresses: number;
  bySource: Record<SheetsTimeZoneSource | 'none', number>;
  /** City → time zone pairs learned from addresses that carry a ZIP code. */
  learnedCities: number;
  /** Addresses in split-zone states that could only be guessed (first 50). */
  uncertain: { tab: string; row: number; address: string; timeZone: string }[];
}

/** A follow-up rendered for sending by hand through a contact form. */
export interface SheetsFollowUpMessageDto {
  subject: string;
  body: string;
  contactFormUrl: string | null;
}

// ── Email finder ──────────────────────────────────────────────────────────────

export type EmailFinderJobStatus = 'RUNNING' | 'PAUSED' | 'DONE' | 'CANCELLED';

/** One address the email finder found, as shown in the Dial page notifications. */
export interface EmailFinderFindDto {
  /** The finder row; stable across the realtime event and the status poll. */
  rowId: string;
  jobId: string;
  spreadsheetId: string;
  sheetTitle: string;
  school: string;
  email: string;
  emailType: string | null;
  confidence: number | null;
  /** How it was found, e.g. "Facebook contact info via iPhone emulation". */
  method: string | null;
  sourceUrl: string | null;
  foundAt: string;
  /** Deepen: more addresses for a school that already had one. */
  extra?: boolean;
  /** Phone Hunter: the numbers it added to the row's morePhoneNumbers cell. */
  phones?: string[];
  /** Which hunt produced this find: an address (default) or more numbers. */
  kind?: 'email' | 'phone';
}

export interface EmailFinderStatusDto {
  jobId: string | null;
  status: EmailFinderJobStatus | null;
  /** Rows queued for this tab (rows that already had an email are skipped). */
  total: number;
  /** Rows the finder has finished. */
  done: number;
  found: number;
  contactForms: number;
  /** Rows that already had an email when the tab was queued. */
  alreadyHadEmail: number;
  /** The worker on the user's PC checked in during the last 2 minutes. */
  workerOnline: boolean;
  workerLastSeen: string | null;
  retrying?: number;
  failed?: number;
  issues?: { school: string; note: string }[];
  /** The tab's latest finds, newest first. */
  recentFinds?: EmailFinderFindDto[];
  /** Profile mode: rows whose school published something a sentence can use. */
  withProfile?: number;
  /** Deepen mode's own figures (found = rows that gained an address). */
  deepen?: EmailFinderDeepenDto;
  /** Phone Hunter's own figures (found = rows that gained a number). */
  phones?: EmailFinderPhonesDto;
  /**
   * Why the job stopped by itself: the destination spreadsheet could not be
   * opened by its Google account, so the queue was cancelled instead of retried
   * forever. Null for a job that has not been stopped this way.
   */
  note?: string | null;
}

/**
 * Phone Hunter (mode PHONE). It hunts the numbers a school publishes beyond the
 * one Google's Business Profile already gave the sheet: the front desk, the
 * owner's mobile, a second branch, a WhatsApp line. Every number is written into
 * the tab's morePhoneNumbers column, at most one cell's worth (10) per row.
 */
export interface EmailFinderPhonesDto {
  /** Rows of the tab whose hunt has finished. */
  rowsDone: number;
  /** New numbers written into the morePhoneNumbers column. */
  numbersAdded: number;
  /** Rows whose hunt found nothing beyond the numbers already on the row. */
  withoutNewNumbers: number;
  /** Rows skipped: the cell already holds the limit (10). */
  full: number;
  /** Rows skipped: nothing to search with (no name, site, social or phone). */
  nothingToSearch: number;
  /** The most numbers one cell may hold. */
  cellLimit: number;
  /** Rows of other finder jobs queued ahead (a phone hunt yields to them). */
  waitingBehind: number;
}

export interface EmailFinderDeepenDto {
  /** Rows skipped: the collect-every-address engine already researched them. */
  alreadyDeep: number;
  /** Rows skipped: no address yet (the normal email finder's job). */
  noAddress: number;
  /** New addresses Deepen found for this tab. */
  addressesAdded: number;
  /** Rows of other finder jobs queued ahead (Deepen yields to them). */
  waitingBehind: number;
}

/** Addresses outreach no longer emails because they hard-bounced. */
export interface EmailBouncesDto {
  total: number;
  recent: {
    address: string;
    reason: string | null;
    statusCode: string | null;
    bouncedAt: string;
  }[];
}

// ---------------------------------------------------------------------------
// Facebook groups (workers/email-finder/fb_*.py). One rolling run per user,
// started from the Dial page and executed by the worker on the user's PC.
// ---------------------------------------------------------------------------

export type FbGroupsRunStatus = 'RUNNING' | 'PAUSED' | 'DONE' | 'CANCELLED';

/**
 * The pipeline a run moves through. The worker decides when to advance: it is
 * the one that knows how many searches the plan still has.
 */
export type FbGroupsStage = 'SEARCH' | 'JOIN' | 'ENGAGE' | 'OUTREACH';

export interface FbGroupsStatusDto {
  runId: string | null;
  status: FbGroupsRunStatus | null;
  stage: FbGroupsStage | null;
  searches: number;
  groupsFound: number;
  joined: number;
  likes: number;
  comments: number;
  replies: number;
  follows: number;
  dms: number;
  /** Comments a human should read before anything else is posted. */
  reviewQueued: number;
  /** What the worker said about its last batch. */
  note: string | null;
  startedAt: string | null;
  updatedAt: string | null;
  workerOnline: boolean;
  workerLastSeen: string | null;
  /** How much of the address book the search plan covers, once the worker has built it. */
  plan?: FbGroupsPlanDto | null;
}

export interface FbGroupsPlanDto {
  addresses: number;
  covered: number;
  searches: number;
  uncovered: number;
  builtAt: string | null;
}
