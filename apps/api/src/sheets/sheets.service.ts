/**
 * SheetsService
 *
 *  - Google OAuth (Sheets + Drive metadata + Gmail send), same pattern as
 *    GoogleCalendarService.
 *  - Lists spreadsheets and their tabs for the Dial page picker.
 *  - Post-call push: finds the row whose phoneNumber matches the dialled
 *    number, writes "<statuses>, <note>, from: <caller>, time: <their time>"
 *    into the Status column (created if missing) and schedules the 48-hour
 *    follow-up email.
 *  - Checks the "U.S. Conquest" addresses against the time zone resolver and
 *    learns city → zone pairs from them.
 */

import { randomUUID } from 'crypto';

import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { GoogleSheetsConnection, Prisma } from '@prisma/client';
import {
  MORE_PHONE_NUMBERS_HEADER,
  pickFollowUpTemplate,
  pickJobSequence,
  SHEETS_PORTALS,
  US_STATES,
  type PushCallResultDto,
  type SheetDialListDto,
  type SheetsConnectionStatusDto,
  type SheetsEmailStatus,
  type SheetsFollowUpDto,
  type SheetsMorePhoneNumbersDto,
  type SheetsPortal,
  type SheetsPortalStatusDto,
  type SheetsSpreadsheetDto,
  type SheetsStatusDto,
  type SheetsTimeZoneCheckDto,
  type SheetsTimeZoneSource,
  type SheetTabDto,
} from '@pstn-twilio/shared';

import {
  decryptSecret,
  encryptSecret,
  signPayload,
  verifySignedPayload,
} from '../common/secret-box';
import { PrismaService } from '../prisma/prisma.service';

import type { FinderRowInput } from './email-finder.service';
import { isJobSequence, sequenceLength } from './follow-up-sequences';
import { rowRecord, type RowData } from './follow-up-vars';
import { cleanProfile } from './school-profile';
import {
  cityKey,
  parseUsAddress,
  resolveTimeZone,
  SheetsTimezoneService,
} from './sheets-timezone.service';
import { SheetsConfig } from './sheets.config';
import {
  a1,
  cellHasPhone,
  columnLetter,
  extractEmails,
  formatStatusTime,
  joinRecipients,
  nationalDigits,
  normalizeHeader,
  sharesRecipient,
  stripCountryCode,
} from './sheets.util';
import { personaliseStatus } from './status-sentences';

// Optional: lets the follow-up sweep see replies and stop a sequence.
export const GMAIL_READ_SCOPE = 'https://www.googleapis.com/auth/gmail.readonly';
// Requested so the consent covers Docs while the user is already there; nothing
// reads a Doc yet, so a connect that declines it still counts as a success.
export const DOCS_SCOPE = 'https://www.googleapis.com/auth/documents';
// The CV every outreach email attaches is a Google Doc in the operator's Drive:
// Drive hands one out as a PDF, and the per-business copy ("<title>.CV") is made
// with files.copy. Google offers no narrower scope for that — `drive.file` only
// covers files this app created, and the CV template was not — so this is the
// full Drive scope, granted knowingly by the operator.
export const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive';
const OPTIONAL_SCOPES = [GMAIL_READ_SCOPE, DOCS_SCOPE];
const SCOPES = [
  'openid',
  'email',
  'https://www.googleapis.com/auth/spreadsheets',
  DRIVE_SCOPE,
  'https://www.googleapis.com/auth/gmail.send',
  ...OPTIONAL_SCOPES,
];

const STATUS_HEADER = 'Status';
const FOLLOW_UP_DELAY_MS = 48 * 60 * 60 * 1000;
// A school already emailed this recently doesn't get a second cold email.
const RECENT_EMAIL_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
const STATE_TTL_MS = 15 * 60_000;
// A tab's header row and cells, kept so a status push (and the Dial page's
// dial list) does not pay for two Google reads every time. Five minutes is a
// compromise: recent enough that a number added in the browser is found, long
// enough that a run of calls from one tab only reads it once.
const SHEET_SNAPSHOT_TTL_MS = 5 * 60_000;
const SHEET_SNAPSHOT_LIMIT = 6;

type OAuthState = { u: string; exp: number; n: string; p?: SheetsPortal };
export type Cell = string | number | boolean | null | undefined;
export type Row = Cell[];

/**
 * The portal that owns the job-application workbook. Everything the /magenta
 * job portal touches — that workbook, the CV in its Drive, the application
 * emails — belongs to aalkheder94@gmail.com, whatever page asked for it.
 */
const JOB_PORTAL: SheetsPortal = 'magenta';

/**
 * What the user is told when Google refuses a spreadsheet: the account holding
 * the token cannot open the file. Google's own words ("The caller does not have
 * permission") name neither the problem nor the fix, and after a reconnect of
 * the other account they are simply confusing.
 */
export const NO_ACCESS_MESSAGE =
  'This Google account cannot access the selected spreadsheet. Please choose another sheet on the Dial page.';

/** One read of a tab: its dimensions, header row and every cell. */
interface SheetSnapshot {
  at: number;
  sheetId: number;
  columnCount: number;
  headers: string[];
  cols: Columns;
  rows: Row[];
}

/**
 * Why a Sheets call failed:
 *  - `no-access` — Google refused this spreadsheet (403/404 for the file): the
 *    account whose token we used cannot open it.
 *  - `token` — the grant itself is no good (revoked, expired, other client), so
 *    the account has to be reconnected.
 *  - `not-connected` — that portal has never been connected.
 *  - `not-configured` — the API is missing the env vars for that portal's client.
 *  - `unknown` — anything else (a real Google failure, quota, a bad range).
 */
export type SheetsErrorReason =
  | 'no-access'
  | 'token'
  | 'not-connected'
  | 'not-configured'
  | 'unknown';

export class SheetsUnavailableError extends Error {
  constructor(
    msg: string,
    readonly reason: SheetsErrorReason = 'unknown',
  ) {
    super(msg);
    this.name = 'SheetsUnavailableError';
  }
}

/** Google refused the spreadsheet itself: the account cannot open the file. */
export function isNoAccessError(err: unknown): boolean {
  return err instanceof SheetsUnavailableError && err.reason === 'no-access';
}

/**
 * The portal a stored connection belongs to. The column is free text, so a value
 * this build does not know reads as the martial-arts account.
 */
export function portalOf(value: string | null | undefined): SheetsPortal {
  return value === 'magenta' ? 'magenta' : 'default';
}

@Injectable()
export class SheetsService {
  private readonly logger = new Logger(SheetsService.name);
  private readonly accessTokens = new Map<string, { token: string; expiresAt: number }>();
  // Tabs read for the email sweeps: one read serves every email a sweep sends from a tab.
  private readonly tabCache = new Map<string, { at: number; rows: RowData[] }>();
  // Tabs read for status pushes and the dial list, keyed by spreadsheet + tab.
  private readonly snapshots = new Map<string, SheetSnapshot>();
  // Parallel dial-list/push requests share one in-flight read of the same tab.
  private readonly snapshotReads = new Map<string, Promise<SheetSnapshot>>();
  /**
   * Which portal could open a spreadsheet, learned from a successful read or
   * from a Drive listing. It only saves the one failed request a wrong guess
   * costs; the fallback in openSpreadsheet is what decides.
   */
  private readonly spreadsheetPortals = new Map<string, SheetsPortal>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly cfg: SheetsConfig,
    private readonly tz: SheetsTimezoneService,
  ) {}

  // ── OAuth ─────────────────────────────────────────────────────────────────

  /** Both connections, so Settings can show one line per Google account. */
  async status(userId: string): Promise<SheetsConnectionStatusDto> {
    const connections = await this.prisma.googleSheetsConnection.findMany({ where: { userId } });
    const portals = SHEETS_PORTALS.map((portal) =>
      this.portalStatus(
        portal,
        connections.find((c) => c.portal === portal),
      ),
    );
    // The flat fields describe "default", which is what the Dial page and every
    // older caller mean by "connected".
    const primary = portals[0]!;
    return {
      connected: primary.connected,
      email: primary.email,
      configured: primary.configured,
      missing: primary.missing,
      client: primary.portal,
      projectId: primary.projectId,
      expectedEmail: primary.expectedEmail,
      portals,
    };
  }

  private portalStatus(
    portal: SheetsPortal,
    conn: GoogleSheetsConnection | undefined,
  ): SheetsPortalStatusDto {
    const client = this.cfg.client(portal);
    return {
      portal,
      label: client.label,
      purpose: client.purpose,
      expectedEmail: client.expectedEmail ?? null,
      email: conn?.googleEmail ?? null,
      connected: Boolean(conn),
      configured: this.cfg.isConfigured(portal),
      missing: this.cfg.missing(portal),
      projectId: client.projectId ?? null,
    };
  }

  /** The account this portal is reserved for, for the messages that name it. */
  private accountLabel(portal: SheetsPortal): string {
    const client = this.cfg.client(portal);
    const account = client.expectedEmail ? ` (${client.expectedEmail})` : '';
    return `the ${client.label} account${account}`;
  }

  authorizationUrl(userId: string, portal: SheetsPortal = 'default'): string {
    this.requireConfigured(portal);
    const client = this.cfg.client(portal);
    const state = signPayload(
      {
        u: userId,
        exp: Date.now() + STATE_TTL_MS,
        n: randomUUID(),
        p: portal,
      } satisfies OAuthState,
      this.cfg.stateSigningSecret!,
    );
    const params = new URLSearchParams({
      client_id: client.clientId!,
      redirect_uri: client.redirectUri,
      response_type: 'code',
      scope: SCOPES.join(' '),
      access_type: 'offline',
      prompt: 'consent',
      include_granted_scopes: 'true',
      state,
    });
    // Google treats this as a hint only, but it opens the chooser on the right
    // account instead of whichever one happens to be signed in.
    if (client.expectedEmail) params.set('login_hint', client.expectedEmail);
    return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
  }

  async completeAuthorization(code: string, state: string): Promise<SheetsPortal> {
    const payload = verifySignedPayload<OAuthState>(state, this.cfg.stateSigningSecret!);
    if (!payload || payload.exp < Date.now()) {
      throw new SheetsUnavailableError('The Google sign-in link expired. Try connecting again.');
    }
    const portal: SheetsPortal = payload.p === 'magenta' ? 'magenta' : 'default';
    this.requireConfigured(portal);
    const client = this.cfg.client(portal);

    const tokens = await this.tokenRequest(portal, {
      grant_type: 'authorization_code',
      code,
      redirect_uri: client.redirectUri,
    });
    if (!tokens.refresh_token) {
      throw new SheetsUnavailableError(
        'Google did not return offline access. Remove the app at myaccount.google.com/permissions and connect again.',
      );
    }
    const granted = String(tokens.scope ?? '');
    const missing = SCOPES.filter(
      (s) => s.startsWith('https://') && !OPTIONAL_SCOPES.includes(s) && !granted.includes(s),
    );
    if (missing.length > 0) {
      throw new SheetsUnavailableError(
        'Not every permission was granted. Connect again and tick all the boxes (Sheets, Drive file list, Gmail send).',
      );
    }

    // The consent screen lets any signed-in Google account through, so the
    // account is checked here: a client reserved for one mailbox must not end up
    // writing another person's Sheets. This is the check the single-connection
    // version could not make — connecting the second account wiped the first.
    const googleEmail = emailFromIdToken(tokens.id_token);
    const wrongAccount = accountMismatchError(client.expectedEmail, googleEmail);
    if (wrongAccount) throw new SheetsUnavailableError(wrongAccount);

    const data = {
      googleEmail,
      refreshTokenEncrypted: encryptSecret(tokens.refresh_token, this.cfg.tokenEncryptionKey!),
      scopes: granted,
    };
    await this.prisma.googleSheetsConnection.upsert({
      where: { userId_portal: { userId: payload.u, portal } },
      create: { userId: payload.u, portal, ...data },
      update: data,
    });
    this.accessTokens.set(this.tokenKey(payload.u, portal), {
      token: tokens.access_token,
      expiresAt: Date.now() + (Number(tokens.expires_in ?? 3600) - 60) * 1000,
    });
    // The newly granted account can open files the other one could not: forget
    // what earlier attempts learned, so the next call works it out again.
    for (const key of [...this.spreadsheetPortals.keys()]) {
      if (key.startsWith(`${payload.u}|`)) this.spreadsheetPortals.delete(key);
    }
    this.logger.log(`${this.cfg.client(portal).label} Google account connected (${googleEmail}).`);
    return portal;
  }

  /** Disconnect one portal; the other one's token is left alone. */
  async disconnect(userId: string, portal: SheetsPortal = 'default'): Promise<void> {
    const conn = await this.prisma.googleSheetsConnection.findUnique({
      where: { userId_portal: { userId, portal } },
    });
    if (!conn) return;
    this.accessTokens.delete(this.tokenKey(userId, portal));
    // Deleting the connection also drops its logs, including pending emails.
    await this.prisma.googleSheetsConnection.delete({
      where: { userId_portal: { userId, portal } },
    });
    try {
      const rt = decryptSecret(conn.refreshTokenEncrypted, this.cfg.tokenEncryptionKey!);
      await fetch('https://oauth2.googleapis.com/revoke', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ token: rt }),
      });
    } catch (err) {
      this.logger.warn(`Google token revoke failed: ${(err as Error).message}`);
    }
  }

  // ── Spreadsheet / tab listing ─────────────────────────────────────────────

  // ── Which Google account works which spreadsheet ──────────────────────────

  private tokenKey(userId: string, portal: SheetsPortal): string {
    return `${userId}|${portal}`;
  }

  private spreadsheetKey(userId: string, spreadsheetId: string): string {
    return `${userId}|${spreadsheetId}`;
  }

  /**
   * The account a spreadsheet is expected to belong to: the job-application
   * workbook always belongs to the job portal; anything else is whatever the
   * last successful read taught us, and the martial-arts account until then.
   * A guess — openSpreadsheet is what actually decides.
   */
  portalForSpreadsheet(userId: string, spreadsheetId: string): SheetsPortal {
    if (spreadsheetId === this.cfg.jobSheetId) return JOB_PORTAL;
    return this.spreadsheetPortals.get(this.spreadsheetKey(userId, spreadsheetId)) ?? 'default';
  }

  private learnPortal(userId: string, spreadsheetId: string, portal: SheetsPortal): void {
    const key = this.spreadsheetKey(userId, spreadsheetId);
    this.spreadsheetPortals.delete(key);
    this.spreadsheetPortals.set(key, portal);
    // A Drive listing remembers thousands of ids; the map is only a shortcut.
    while (this.spreadsheetPortals.size > 500) {
      const oldest = this.spreadsheetPortals.keys().next().value;
      if (oldest === undefined) break;
      this.spreadsheetPortals.delete(oldest);
    }
  }

  async hasConnection(userId: string, portal: SheetsPortal): Promise<boolean> {
    const conn = await this.prisma.googleSheetsConnection.findUnique({
      where: { userId_portal: { userId, portal } },
      select: { id: true },
    });
    return Boolean(conn);
  }

  private notConnectedError(portal: SheetsPortal): SheetsUnavailableError {
    return new SheetsUnavailableError(
      `Google Sheets is not connected for ${this.accountLabel(portal)}. Connect it in Settings → Google Sheets & Gmail.`,
      'not-connected',
    );
  }

  private noAccessError(spreadsheetId: string, cause?: unknown): SheetsUnavailableError {
    this.logger.warn(
      `No Google account could open spreadsheet ${spreadsheetId}` +
        (cause instanceof Error ? `: ${cause.message}` : ''),
    );
    return new SheetsUnavailableError(NO_ACCESS_MESSAGE, 'no-access');
  }

  /**
   * Open a spreadsheet under the account that can actually read it, and return
   * the token, the portal and whatever the probe read.
   *
   * The job-application workbook always uses the job portal; everything else
   * tries its likely account first and then the other one. That fallback is what
   * survives two accounts being connected to one app: a sheet shared only with
   * the operator's second mailbox stops being invisible, and a sheet whose
   * account was never connected says so instead of Google's "The caller does not
   * have permission".
   *
   * `probe` must be a read. It decides access, and its result is returned, so the
   * caller does not pay for a second request.
   */
  async openSpreadsheet<T>(
    userId: string,
    spreadsheetId: string,
    probe: (token: string) => Promise<T>,
  ): Promise<{
    portal: SheetsPortal;
    token: string;
    connection: { id: string; portal: string };
    result: T;
  }> {
    const preferred = this.portalForSpreadsheet(userId, spreadsheetId);
    const order: SheetsPortal[] = [preferred, preferred === 'magenta' ? 'default' : 'magenta'];
    const failures: { portal: SheetsPortal; error: unknown }[] = [];
    let connected = false;

    for (const portal of order) {
      if (!(await this.hasConnection(userId, portal))) {
        failures.push({ portal, error: this.notConnectedError(portal) });
        continue;
      }
      connected = true;
      try {
        const token = await this.getAccessToken(userId, portal);
        const result = await probe(token);
        const connection = await this.prisma.googleSheetsConnection.findUnique({
          where: { userId_portal: { userId, portal } },
          select: { id: true, portal: true },
        });
        if (!connection) {
          failures.push({ portal, error: this.notConnectedError(portal) });
          continue;
        }
        this.learnPortal(userId, spreadsheetId, portal);
        return { portal, token, connection, result };
      } catch (err) {
        failures.push({ portal, error: err });
        // A refusal of the file is worth a try under the other account; a real
        // Google failure (quota, a bad range) would fail there too, and retrying
        // it would only hide the message meant for the user.
        if (!isNoAccessError(err)) break;
      }
    }

    if (!connected) throw this.notConnectedError(preferred);
    // Which failure to report. A missing or revoked connection is the thing the
    // user can fix, and either may be why the file looks inaccessible; only when
    // both accounts are present and both are refused is "choose another sheet"
    // the whole truth.
    const fixable = failures.find(
      (f) =>
        f.error instanceof SheetsUnavailableError &&
        (f.error.reason === 'not-connected' || f.error.reason === 'token'),
    );
    if (fixable) {
      this.logger.warn(
        `Spreadsheet ${spreadsheetId} unreachable: ${(fixable.error as Error).message}`,
      );
      throw fixable.error;
    }
    const denied = failures.find((f) => isNoAccessError(f.error));
    if (denied) throw this.noAccessError(spreadsheetId, denied.error);
    // Nothing was refused: report the first real failure, not the fallback's.
    throw failures[0]!.error;
  }

  // ── Spreadsheet / tab listing ─────────────────────────────────────────────

  async listSpreadsheets(
    userId: string,
    portal: SheetsPortal = 'default',
  ): Promise<SheetsSpreadsheetDto[]> {
    const token = await this.getAccessToken(userId, portal);
    const out: SheetsSpreadsheetDto[] = [];
    let pageToken: string | undefined;
    do {
      const url = new URL('https://www.googleapis.com/drive/v3/files');
      url.searchParams.set(
        'q',
        "mimeType='application/vnd.google-apps.spreadsheet' and trashed=false",
      );
      url.searchParams.set('fields', 'nextPageToken,files(id,name)');
      url.searchParams.set('pageSize', '1000');
      url.searchParams.set('orderBy', 'modifiedTime desc');
      if (pageToken) url.searchParams.set('pageToken', pageToken);
      const body = await this.google<{
        files?: { id: string; name: string }[];
        nextPageToken?: string;
      }>(token, url.toString(), 'list spreadsheets');
      for (const f of body.files ?? []) {
        out.push({ spreadsheetId: f.id, name: f.name });
        // This account can open it: no failed guess on the next push.
        this.learnPortal(userId, f.id, portal);
      }
      pageToken = body.nextPageToken;
    } while (pageToken && out.length < 5000);
    return out;
  }

  async listSheetTabs(
    userId: string,
    spreadsheetId: string,
    portal?: SheetsPortal,
  ): Promise<SheetTabDto[]> {
    const tabs = portal
      ? await this.fetchTabs(await this.getAccessToken(userId, portal), spreadsheetId)
      : (
          await this.openSpreadsheet(userId, spreadsheetId, (token) =>
            this.fetchTabs(token, spreadsheetId),
          )
        ).result;
    return tabs.map(({ sheetId, title }) => ({ sheetId, title }));
  }

  /**
   * Every row of a tab with something in its phone column, in sheet order, so
   * the Dial page can call them one after another. Rows keep the numbers Google
   * Sheets shows (header = row 1).
   */
  async dialList(
    userId: string,
    spreadsheetId: string,
    sheetTitle: string,
  ): Promise<SheetDialListDto> {
    const open = await this.openSpreadsheet(userId, spreadsheetId, (token) =>
      this.snapshot(token, spreadsheetId, sheetTitle),
    );
    const { cols, rows } = open.result;
    if (cols.phone === -1) return { sheetTitle, phoneColumn: null, rows: [] };
    const out: SheetDialListDto['rows'] = [];
    for (let i = 1; i < rows.length; i++) {
      const row = rows[i] ?? [];
      const phone = text(row[cols.phone]).trim();
      if (!phone) continue;
      out.push({
        row: i + 1,
        name: cols.school !== -1 ? text(row[cols.school]).trim().slice(0, 200) : '',
        phone: phone.slice(0, 200),
        status: cols.status !== -1 ? text(row[cols.status]).trim().slice(0, 300) : '',
      });
    }
    return { sheetTitle, phoneColumn: columnLetter(cols.phone + 1), rows: out };
  }

  // ── Tab snapshots ─────────────────────────────────────────────────────────

  private snapshotKey(spreadsheetId: string, sheetTitle: string): string {
    return `${spreadsheetId}|${sheetTitle}`;
  }

  /**
   * A recent read of the tab, or a fresh one. Both the dial list and a status
   * push work from it, so a run of calls reads the tab once instead of twice
   * per call. The tab's list of tabs and its cells are read together: one round
   * trip's worth of latency instead of two.
   */
  private async snapshot(
    token: string,
    spreadsheetId: string,
    sheetTitle: string,
  ): Promise<SheetSnapshot> {
    const key = this.snapshotKey(spreadsheetId, sheetTitle);
    const cached = this.snapshots.get(key);
    if (cached && Date.now() - cached.at < SHEET_SNAPSHOT_TTL_MS) return cached;

    const inFlight = this.snapshotReads.get(key);
    if (inFlight) return inFlight;

    const read = (async () => {
      const tabsPromise = this.fetchTabs(token, spreadsheetId);
      const rowsPromise = this.fetchRows(token, spreadsheetId, sheetTitle);
      // A deleted tab fails both reads; neither may surface as an unhandled
      // rejection while the other one decides which error the caller sees.
      void rowsPromise.catch(() => undefined);
      const tabs = await tabsPromise;
      const tab = tabs.find((t) => t.title === sheetTitle);
      if (!tab) {
        void rowsPromise.catch(() => undefined);
        throw new NotFoundException(`Tab "${sheetTitle}" no longer exists.`);
      }
      const rows = await rowsPromise;
      const headers = (rows[0] ?? []).map(normalizeHeader);
      const snapshot: SheetSnapshot = {
        at: Date.now(),
        sheetId: tab.sheetId,
        columnCount: tab.columnCount,
        headers,
        cols: findColumns(headers),
        rows,
      };
      this.rememberSnapshot(key, snapshot);
      return snapshot;
    })().finally(() => this.snapshotReads.delete(key));

    this.snapshotReads.set(key, read);
    return read;
  }

  private rememberSnapshot(key: string, snapshot: SheetSnapshot): void {
    this.snapshots.delete(key);
    this.snapshots.set(key, snapshot);
    while (this.snapshots.size > SHEET_SNAPSHOT_LIMIT) {
      const oldest = this.snapshots.keys().next().value;
      if (oldest === undefined) break;
      this.snapshots.delete(oldest);
    }
  }

  /**
   * Record the cell a push just wrote in the cached copy, so correcting a status
   * one call after another does not need the tab read again.
   */
  private patchSnapshotStatus(
    spreadsheetId: string,
    sheetTitle: string,
    rowIndex: number,
    column: number,
    cellValue: string,
    wroteHeader: boolean,
  ): void {
    const snapshot = this.snapshots.get(this.snapshotKey(spreadsheetId, sheetTitle));
    if (!snapshot) return;
    const row = snapshot.rows[rowIndex - 1];
    if (row) row[column] = cellValue;
    if (wroteHeader) {
      // A Status column the tab did not have: its header is part of the tab now.
      const header = (snapshot.rows[0] ??= []);
      header[column] = STATUS_HEADER;
      snapshot.headers[column] = normalizeHeader(STATUS_HEADER);
      snapshot.cols = findColumns(snapshot.headers);
      snapshot.columnCount = Math.max(snapshot.columnCount, column + 1);
    }
    snapshot.at = Date.now();
  }

  // ── Post-call push ────────────────────────────────────────────────────────

  /**
   * Write one call's outcome into the lead's Status cell.
   *
   * This is on the Dial page's "choose a status" path, so it is built for
   * latency: the tab comes from the cached snapshot (a warm push makes one
   * Google request, the write, not three reads and a write), the time zone and
   * the school profile are resolved while the caller waits, and the sheet write
   * runs alongside the follow-up bookkeeping instead of before it.
   */
  async pushCallResult(userId: string, dto: PushCallResultDto): Promise<SheetsStatusDto> {
    const target = nationalDigits(dto.destinationE164);
    if (!target)
      throw new SheetsUnavailableError(`"${dto.destinationE164}" is not a US/UK number.`);

    // One read decides the account and supplies the tab: the snapshot is cached,
    // so the lines below cost no second Google request.
    const open = await this.openSpreadsheet(userId, dto.spreadsheetId, (token) =>
      this.snapshot(token, dto.spreadsheetId, dto.sheetTitle),
    );
    const { token, connection: conn } = open;
    const snapshot = await this.snapshot(token, dto.spreadsheetId, dto.sheetTitle);
    const { rows, headers, cols } = snapshot;
    if (headers.length === 0) throw new NotFoundException(`"${dto.sheetTitle}" has no header row.`);
    if (cols.phone === -1) {
      throw new NotFoundException(`No "phoneNumber" column in row 1 of "${dto.sheetTitle}".`);
    }

    const matches: number[] = [];
    for (let i = 1; i < rows.length; i++) {
      if (cellHasPhone(text(rows[i]?.[cols.phone]), target)) matches.push(i);
    }
    if (matches.length === 0) {
      throw new NotFoundException(
        `${stripCountryCode(dto.destinationE164)} isn't in the phoneNumber column of "${dto.sheetTitle}".`,
      );
    }
    const rowIdx = matches[0]!;
    const row = rows[rowIdx] ?? [];

    const statusCol = cols.status !== -1 ? cols.status : firstEmptyColumn(rows);
    const callEndedAt = new Date(dto.callEndedAt);
    const schoolName = cols.school !== -1 ? text(row[cols.school]).trim() || null : null;
    // Everything the cell needs is independent of the write, so it is all
    // resolved at once: the lead's time zone, the worker's profile sentences and
    // the follow-up decision (three database round trips in a row before).
    const [zone, profile, contactFormUrl] = await Promise.all([
      this.tz.resolve(rowAddress(row, cols), dto.destinationE164),
      this.findSchoolProfile(userId, dto, rowIdx + 1, cols, row),
      Promise.resolve(cols.contactForm !== -1 ? text(row[cols.contactForm]).trim() || null : null),
    ]);
    const { timeZone, source } = zone;
    const personalisation = personaliseStatus({
      tags: dto.orderedTags,
      profile,
      school: schoolName,
      // A re-push of the same row and statuses writes the same sentences.
      seed: `${dto.spreadsheetId}:${dto.sheetTitle}:${rowIdx + 1}:${dto.orderedTags.join('|')}`,
    });
    const cellValue = buildCellValue(
      dto,
      formatStatusTime(callEndedAt, timeZone),
      personalisation.sentences,
    );

    const data = [
      {
        range: a1(dto.sheetTitle, `${columnLetter(statusCol + 1)}${rowIdx + 1}`),
        values: [[cellValue]],
      },
    ];
    if (cols.status === -1) {
      data.push({
        range: a1(dto.sheetTitle, `${columnLetter(statusCol + 1)}1`),
        values: [[STATUS_HEADER]],
      });
    }
    // The write and the follow-up bookkeeping wait on different services, so
    // they run together. The write's promise is never left floating, so a
    // rejection here can only surface as this request's error.
    const write = (
      statusCol + 1 > snapshot.columnCount
        ? this.appendColumns(
            token,
            dto.spreadsheetId,
            snapshot.sheetId,
            statusCol + 1 - snapshot.columnCount,
          )
        : Promise.resolve()
    ).then(() =>
      // RAW so a note starting with "=" or "+" stays text.
      this.google(
        token,
        `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(dto.spreadsheetId)}/values:batchUpdate`,
        'write status',
        { method: 'POST', body: { valueInputOption: 'RAW', data } },
      ),
    );
    const bookedDemo = dto.orderedTags.includes('Booked a demo');
    const followUp = this.logPush({
      connectionId: conn.id,
      dto,
      rowIdx,
      headers,
      row,
      // Every address in the email cell: the follow-up goes to all of them.
      recipients: extractEmails(text(row[cols.email])),
      cellValue,
      personalisation,
      timeZone,
      schoolName,
      contactFormUrl,
      callEndedAt,
      bookedDemo,
    });

    const [, { email, dueAt }] = await Promise.all([write, followUp]);

    // The cached tab now holds what was written, so re-picking a status for the
    // same lead overwrites the cell without reading the tab again.
    this.patchSnapshotStatus(
      dto.spreadsheetId,
      dto.sheetTitle,
      rowIdx + 1,
      statusCol,
      cellValue,
      cols.status === -1,
    );

    return {
      spreadsheetId: dto.spreadsheetId,
      sheetTitle: dto.sheetTitle,
      rowIndex: rowIdx + 1,
      duplicateRows: matches.slice(1).map((i) => i + 1),
      cellValue,
      personalisation: personalisation.sentences,
      personalisationNote: personalisation.note,
      timeZone,
      timeZoneSource: source,
      emailStatus: email.status,
      emailTo: email.to,
      emailTemplate: email.template,
      emailDueAt: dueAt?.toISOString() ?? null,
      emailNote: email.note,
    };
  }

  /**
   * Decide the follow-up email and record the push: the row that was written,
   * what it says and when the lead's email is due.
   */
  private async logPush(input: {
    connectionId: string;
    dto: PushCallResultDto;
    rowIdx: number;
    headers: string[];
    row: Row;
    recipients: readonly string[];
    cellValue: string;
    personalisation: ReturnType<typeof personaliseStatus>;
    timeZone: string;
    schoolName: string | null;
    contactFormUrl: string | null;
    callEndedAt: Date;
    bookedDemo: boolean;
  }): Promise<{
    email: Awaited<ReturnType<SheetsService['planFollowUp']>>;
    dueAt: Date | null;
  }> {
    const { connectionId, dto, callEndedAt } = input;
    const email = await this.planFollowUp(
      connectionId,
      dto,
      input.recipients,
      input.contactFormUrl,
    );
    const dueAt = ['PENDING', 'MANUAL', 'WAITING_RESEARCH'].includes(email.status)
      ? new Date(
          Math.max(
            callEndedAt.getTime() +
              // A job application starts the same day; the martial-arts follow-up
              // keeps the 48 hours it always had.
              (email.template && isJobSequence(email.template) ? 0 : FOLLOW_UP_DELAY_MS),
            Date.now(),
          ),
        )
      : null;

    // An overwrite replaces the earlier outcome, so its unsent email goes too.
    // A sequence that has already started keeps going (the new push doesn't
    // email them again), unless they booked a demo: then it stops.
    await this.prisma.$transaction([
      this.prisma.sheetsPushLog.updateMany({
        where: {
          connectionId,
          destinationE164: dto.destinationE164,
          emailStatus: { in: ['PENDING', 'MANUAL', 'WAITING_RESEARCH', 'FORM_PREPARING'] },
          ...(input.bookedDemo ? {} : { emailSentAt: null }),
        },
        data: {
          emailStatus: 'CANCELLED',
          emailError: input.bookedDemo
            ? 'Booked a demo; sequence stopped.'
            : 'Replaced by a newer push.',
        },
      }),
      this.prisma.sheetsPushLog.create({
        data: {
          connectionId,
          spreadsheetId: dto.spreadsheetId,
          sheetTitle: dto.sheetTitle,
          rowIndex: input.rowIdx + 1,
          destinationE164: dto.destinationE164,
          callerE164: dto.callerE164,
          tags: dto.orderedTags,
          customNote: dto.customNote?.trim() || null,
          cellValue: input.cellValue,
          ...(input.personalisation.sentences.length
            ? { personalisation: input.personalisation.sentences }
            : {}),
          timeZone: input.timeZone,
          schoolName: input.schoolName,
          emailStatus: email.status,
          emailTo: email.to,
          emailTemplate: email.template,
          emailDueAt: dueAt,
          contactFormUrl: !email.to ? input.contactFormUrl : null,
          rowData: rowRecord(input.headers, input.row) as Prisma.InputJsonValue,
          callEndedAt,
        },
      }),
    ]);

    return { email, dueAt };
  }

  /**
   * The profile the worker built for this sheet row, if it has one.
   *
   * The finder row carries the profile and the sheet row it came from. A row
   * queued after the profile feature knows its index; rows from before it fall
   * back to the dialled number, which is what identifies a lead anyway. Nothing
   * is fetched here: a page read belongs to the worker, and a push must stay
   * fast and never invent a fact.
   */
  private async findSchoolProfile(
    userId: string,
    dto: PushCallResultDto,
    rowIndex: number,
    cols: Columns,
    row: Row,
  ): Promise<ReturnType<typeof cleanProfile>> {
    const jobs = await this.prisma.emailFinderJob.findMany({
      where: { userId, spreadsheetId: dto.spreadsheetId, sheetTitle: dto.sheetTitle },
      select: { id: true },
    });
    if (jobs.length === 0) return null;
    const jobIds = jobs.map((job) => job.id);

    const byIndex = await this.prisma.emailFinderRow.findMany({
      where: { jobId: { in: jobIds }, rowIndex },
      orderBy: { updatedAt: 'desc' },
      select: { profile: true },
    });
    for (const candidate of byIndex) {
      const profile = cleanProfile(candidate.profile);
      if (profile) return profile;
    }

    // Rows queued before the index existed: match the row's own number, or the
    // website host when the number is written differently in the two places.
    // Newest first and a hard cap, so a tab with thousands of rows and no
    // profiles costs one bounded read rather than all of its JSON on every push.
    const target = nationalDigits(dto.destinationE164);
    const host = cols.website !== -1 ? text(row[cols.website]).trim() : '';
    const rows = await this.prisma.emailFinderRow.findMany({
      where: { jobId: { in: jobIds } },
      orderBy: { updatedAt: 'desc' },
      select: { input: true, profile: true },
      take: 1000,
    });
    for (const candidate of rows) {
      const profile = cleanProfile(candidate.profile);
      if (!profile) continue;
      const input = candidate.input as unknown as FinderRowInput;
      const sameNumber = target && nationalDigits(input.phone ?? '') === target;
      if (sameNumber || (host && (input.website ?? '').trim() === host)) return profile;
    }
    return null;
  }

  private async planFollowUp(
    connectionId: string,
    dto: PushCallResultDto,
    recipients: readonly string[],
    contactFormUrl: string | null,
  ): Promise<{
    status: SheetsEmailStatus;
    to: string | null;
    template: string | null;
    note: string | null;
  }> {
    const to = joinRecipients(recipients);
    // The job-application workbook has its own two tags and its own sequences;
    // everything else keeps the martial-arts templates.
    const decision =
      dto.spreadsheetId === this.cfg.jobSheetId
        ? pickJobSequence(dto.orderedTags)
        : pickFollowUpTemplate(dto.orderedTags);
    if (decision.template === null) {
      return { status: 'NONE', to, template: null, note: decision.reason };
    }
    if (!to) {
      return {
        status: 'WAITING_RESEARCH',
        to: null,
        template: decision.template,
        note: contactFormUrl
          ? 'Follow-up will use the contact form after email research is complete.'
          : 'Follow-up is waiting for email research on this school.',
      };
    }
    // A sequence still running (PENDING with an email already sent) counts too.
    // Any shared address counts: a school isn't emailed twice because a second
    // address turned up meanwhile.
    const candidates = await this.prisma.sheetsPushLog.findMany({
      where: {
        connectionId,
        OR: recipients.map((address) => ({
          emailTo: { contains: address, mode: 'insensitive' as const },
        })),
        emailStatus: { in: ['SENT', 'SENDING', 'PENDING'] },
        emailSentAt: { gte: new Date(Date.now() - RECENT_EMAIL_WINDOW_MS) },
      },
      orderBy: { emailSentAt: 'desc' },
      take: 20,
      select: { emailTo: true, emailSentAt: true, emailStatus: true, sequenceStep: true },
    });
    const recent = candidates.find((c) => sharesRecipient(c.emailTo, recipients));
    if (recent) {
      return {
        status: 'NONE',
        to,
        template: decision.template,
        note:
          recent.emailStatus === 'PENDING'
            ? `A follow-up sequence to ${to} is already running (email ${recent.sequenceStep} of ${sequenceLength(decision.template)} is next); not starting another.`
            : `Already emailed ${to} on ${recent.emailSentAt?.toISOString().slice(0, 10)}; not sending another.`,
      };
    }
    return { status: 'PENDING', to, template: decision.template, note: null };
  }

  // ── Follow-up list ────────────────────────────────────────────────────────

  async listFollowUps(userId: string): Promise<SheetsFollowUpDto[]> {
    const rows = await this.prisma.sheetsPushLog.findMany({
      where: { connection: { userId }, emailStatus: { not: 'NONE' } },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
    return rows.map((r) => ({
      id: r.id,
      destinationE164: r.destinationE164,
      sheetTitle: r.sheetTitle,
      rowIndex: r.rowIndex,
      emailTo: r.emailTo,
      emailTemplate: r.emailTemplate,
      emailStatus: r.emailStatus as SheetsEmailStatus,
      sequenceStep: r.sequenceStep,
      emailDueAt: r.emailDueAt?.toISOString() ?? null,
      emailSentAt: r.emailSentAt?.toISOString() ?? null,
      emailError: r.emailError,
      contactFormUrl: r.contactFormUrl,
    }));
  }

  async cancelFollowUp(userId: string, id: string): Promise<void> {
    const res = await this.prisma.sheetsPushLog.updateMany({
      where: {
        id,
        connection: { userId },
        emailStatus: { in: ['PENDING', 'MANUAL', 'WAITING_RESEARCH', 'FORM_PREPARING'] },
      },
      data: { emailStatus: 'CANCELLED', emailError: 'Cancelled by you.' },
    });
    if (res.count === 0) throw new NotFoundException('No pending email with that id.');
  }

  /** A contact-form follow-up the user sent by hand. */
  async markFollowUpSent(userId: string, id: string): Promise<void> {
    const res = await this.prisma.sheetsPushLog.updateMany({
      where: { id, connection: { userId }, emailStatus: 'MANUAL' },
      data: { emailStatus: 'SENT', emailSentAt: new Date(), emailError: null },
    });
    if (res.count === 0) throw new NotFoundException('No contact-form follow-up with that id.');
  }

  /** The lead's row (by normalized header) for a dialed number, or null if it's no longer in the tab. */
  async readLeadRow(
    userId: string,
    spreadsheetId: string,
    sheetTitle: string,
    destinationE164: string,
  ): Promise<RowData | null> {
    const target = nationalDigits(destinationE164);
    if (!target) return null;
    const rows = await this.openSpreadsheet(userId, spreadsheetId, (token) =>
      this.fetchRows(token, spreadsheetId, sheetTitle),
    ).then((open) => open.result);
    const headers = (rows[0] ?? []).map(normalizeHeader);
    const cols = findColumns(headers);
    if (cols.phone === -1) return null;
    const row = rows.slice(1).find((r) => cellHasPhone(text(r?.[cols.phone]), target));
    return row ? rowRecord(headers, row) : null;
  }

  /** Every row of a tab (by normalized header), from a copy at most `maxAgeMs` old. */
  async currentRows(
    userId: string,
    spreadsheetId: string,
    sheetTitle: string,
    maxAgeMs = 10 * 60_000,
  ): Promise<RowData[]> {
    const key = `${spreadsheetId}|${sheetTitle}`;
    const hit = this.tabCache.get(key);
    if (hit && Date.now() - hit.at < maxAgeMs) return hit.rows;
    const rows = await this.openSpreadsheet(userId, spreadsheetId, (token) =>
      this.fetchRows(token, spreadsheetId, sheetTitle),
    ).then((open) => open.result);
    const headers = (rows[0] ?? []).map(normalizeHeader);
    const records = rows.slice(1).map((row) => rowRecord(headers, row));
    this.tabCache.delete(key);
    this.tabCache.set(key, { at: Date.now(), rows: records });
    while (this.tabCache.size > 8) this.tabCache.delete(this.tabCache.keys().next().value!);
    return records;
  }

  async followUpLog(userId: string, id: string) {
    const log = await this.prisma.sheetsPushLog.findFirst({
      where: { id, connection: { userId } },
    });
    if (!log) throw new NotFoundException('No follow-up with that id.');
    return log;
  }

  // ── U.S. Conquest (time zone check and the Phone Hunter's column) ──────────

  /**
   * Give every tab of "U.S. Conquest" the Phone Hunter's column.
   *
   * The workbook's number column is `phoneNumber`: the one number Google's
   * Business Profile carries. `morePhoneNumbers` is where the Phone Hunter writes
   * the school's other numbers (up to 10 per cell, comma-separated), so every tab
   * a caller might dial from needs it. The header is only added where it is
   * missing, and never over a column that holds data: it goes into the first
   * column that is empty in every row, exactly like the email finder's columns.
   */
  async morePhoneNumbersTabs(userId: string): Promise<SheetsMorePhoneNumbersDto> {
    const spreadsheetId = this.cfg.conquestSheetId;
    const open = await this.openSpreadsheet(userId, spreadsheetId, (token) =>
      this.fetchTabs(token, spreadsheetId),
    );
    const token = open.token;
    const tabs = open.result;
    const spreadsheetName = await this.spreadsheetTitle(token, spreadsheetId);
    const result: SheetsMorePhoneNumbersDto = {
      spreadsheetId,
      spreadsheetName,
      tabs: [],
      created: 0,
    };
    if (tabs.length === 0) return result;

    // Where the header already is, in one read of every tab's first row.
    const headerRows = await this.readRanges(
      token,
      spreadsheetId,
      tabs.map((t) => a1(t.title, '1:1')),
      'read U.S. Conquest headers',
    );
    const missing: number[] = [];
    tabs.forEach((tab, i) => {
      // A "1:1" range answers one row of cells: the header row itself.
      const headers = (headerRows[i]?.[0] ?? []).map(normalizeHeader);
      const col = findColumns(headers).morePhones;
      if (col === -1) {
        missing.push(i);
      } else {
        result.tabs[i] = {
          sheetTitle: tab.title,
          column: columnLetter(col + 1),
          created: false,
          skipped: null,
        };
      }
    });

    // The tabs without it: a column that is empty in every row, which needs the
    // whole tab read (a header-less column further right may still hold data).
    const empty = await this.readRanges(
      token,
      spreadsheetId,
      missing.map((i) => a1(tabs[i]!.title)),
      'read U.S. Conquest tabs',
    );
    const writes: { range: string; values: string[][] }[] = [];
    const widen: { sheetId: number; length: number }[] = [];
    missing.forEach((tabIndex, j) => {
      const tab = tabs[tabIndex]!;
      const rows = empty[j] ?? [];
      const dataRows = rows.slice(1).filter((row) => row.some((cell) => text(cell).trim()));
      if (dataRows.length === 0) {
        result.tabs[tabIndex] = {
          sheetTitle: tab.title,
          column: null,
          created: false,
          skipped: 'the tab has no rows yet',
        };
        return;
      }
      const used = Object.values(findColumns((rows[0] ?? []).map(normalizeHeader))).filter(
        (i) => i !== -1,
      );
      const col = firstEmptyColumn(rows, used);
      if (col + 1 > tab.columnCount) {
        widen.push({ sheetId: tab.sheetId, length: col + 1 - tab.columnCount });
      }
      writes.push({
        range: a1(tab.title, `${columnLetter(col + 1)}1`),
        values: [[MORE_PHONES_HEADER]],
      });
      result.tabs[tabIndex] = {
        sheetTitle: tab.title,
        column: columnLetter(col + 1),
        created: true,
        skipped: null,
      };
    });

    for (const { sheetId, length } of widen) {
      await this.appendColumns(token, spreadsheetId, sheetId, length);
    }
    if (writes.length > 0) {
      await this.google(
        token,
        `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}/values:batchUpdate`,
        'add morePhoneNumbers column',
        { method: 'POST', body: { valueInputOption: 'RAW', data: writes } },
      );
      // The header is part of the tab now: a cached copy would say otherwise.
      for (const tab of tabs) this.snapshots.delete(this.snapshotKey(spreadsheetId, tab.title));
    }
    result.created = writes.length;
    result.tabs = result.tabs.filter(Boolean);
    this.logger.log(
      `U.S. Conquest: morePhoneNumbers added to ${writes.length} tab(s), already on ${tabs.length - missing.length}.`,
    );
    return result;
  }

  /** The workbook's own name (the picker shows it), for a message about it. */
  private async spreadsheetTitle(token: string, spreadsheetId: string): Promise<string> {
    try {
      const body = await this.google<{ properties?: { title?: string } }>(
        token,
        `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}?fields=properties.title`,
        'read spreadsheet name',
      );
      return body.properties?.title ?? 'U.S. Conquest';
    } catch {
      // A name is a label on a message; never fail the sweep for it.
      return 'U.S. Conquest';
    }
  }

  /** Several A1 ranges of one workbook in a handful of batchGet requests. */
  private async readRanges(
    token: string,
    spreadsheetId: string,
    ranges: string[],
    ctx: string,
  ): Promise<Row[][]> {
    const out: Row[][] = [];
    for (let i = 0; i < ranges.length; i += 20) {
      const url = new URL(
        `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}/values:batchGet`,
      );
      for (const range of ranges.slice(i, i + 20)) url.searchParams.append('ranges', range);
      const body = await this.google<{ valueRanges?: { values?: Row[] }[] }>(
        token,
        url.toString(),
        ctx,
      );
      for (const vr of body.valueRanges ?? []) out.push(vr.values ?? []);
    }
    // A range Google answers with nothing still occupies its place in the list.
    while (out.length < ranges.length) out.push([]);
    return out;
  }

  async checkConquest(userId: string): Promise<SheetsTimeZoneCheckDto> {
    const spreadsheetId = this.cfg.conquestSheetId;
    const tabs = (
      await this.openSpreadsheet(userId, spreadsheetId, (token) =>
        this.fetchTabs(token, spreadsheetId),
      )
    ).result;
    const token = await this.getAccessToken(
      userId,
      this.portalForSpreadsheet(userId, spreadsheetId),
    );

    const addresses: { tab: string; row: number; address: string }[] = [];
    let noAddress = 0;
    for (let i = 0; i < tabs.length; i += 20) {
      const chunk = tabs.slice(i, i + 20);
      const url = new URL(
        `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}/values:batchGet`,
      );
      for (const t of chunk) url.searchParams.append('ranges', a1(t.title));
      const body = await this.google<{ valueRanges?: { values?: Row[] }[] }>(
        token,
        url.toString(),
        'read U.S. Conquest',
      );
      body.valueRanges?.forEach((vr, j) => {
        const rows = vr.values ?? [];
        const cols = findColumns((rows[0] ?? []).map(normalizeHeader));
        for (let r = 1; r < rows.length; r++) {
          const address = rowAddress(rows[r] ?? [], cols);
          if (address) addresses.push({ tab: chunk[j]!.title, row: r + 1, address });
          else if (rows[r]?.some((c) => text(c).trim())) noAddress++;
        }
      });
    }

    // Learn city → zone from addresses whose ZIP pins the zone; drop cities
    // whose addresses disagree (a city spanning a zone line).
    const votes = new Map<string, Set<string>>();
    for (const { address } of addresses) {
      const parsed = parseUsAddress(address);
      if (!parsed.zip || !parsed.city || !parsed.stateCode) continue;
      const resolved = resolveTimeZone(address, '+1');
      if (resolved.source !== 'zip') continue;
      const key = cityKey(parsed.city, parsed.stateCode);
      votes.set(key, (votes.get(key) ?? new Set()).add(resolved.timeZone));
    }
    const learned: Record<string, string> = {};
    for (const [key, zones] of votes) if (zones.size === 1) learned[key] = [...zones][0]!;
    await this.tz.saveLearnedCities(learned);

    const bySource: Record<SheetsTimeZoneSource | 'none', number> = {
      uk: 0,
      at: 0,
      zip: 0,
      city: 0,
      state: 0,
      guess: 0,
      none: noAddress,
    };
    const uncertain: SheetsTimeZoneCheckDto['uncertain'] = [];
    for (const item of addresses) {
      const resolved = resolveTimeZone(item.address, '+1', learned);
      bySource[resolved.source]++;
      if (resolved.source === 'guess' && uncertain.length < 50) {
        const state = US_STATES.find((s) => s.code === parseUsAddress(item.address).stateCode);
        if (!state || state.timeZones.length > 1)
          uncertain.push({ ...item, timeZone: resolved.timeZone });
      }
    }
    return {
      tabs: tabs.length,
      addresses: addresses.length,
      bySource,
      learnedCities: Object.keys(learned).length,
      uncertain,
    };
  }

  // ── Google API helpers ────────────────────────────────────────────────────

  async fetchTabs(
    token: string,
    spreadsheetId: string,
  ): Promise<{ sheetId: number; title: string; columnCount: number }[]> {
    const body = await this.google<{
      sheets?: {
        properties: { sheetId: number; title: string; gridProperties?: { columnCount?: number } };
      }[];
    }>(
      token,
      `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}?fields=sheets.properties(sheetId,title,gridProperties.columnCount)`,
      'list tabs',
    );
    return (body.sheets ?? []).map(({ properties: p }) => ({
      sheetId: p.sheetId,
      title: p.title,
      columnCount: p.gridProperties?.columnCount ?? 26,
    }));
  }

  async fetchRows(token: string, spreadsheetId: string, sheetTitle: string): Promise<Row[]> {
    const body = await this.google<{ values?: Row[] }>(
      token,
      `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}/values/${encodeURIComponent(a1(sheetTitle))}`,
      'read sheet',
    );
    return body.values ?? [];
  }

  async appendColumns(token: string, spreadsheetId: string, sheetId: number, length: number) {
    await this.google(
      token,
      `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}:batchUpdate`,
      'add Status column',
      {
        method: 'POST',
        body: { requests: [{ appendDimension: { sheetId, dimension: 'COLUMNS', length } }] },
      },
    );
  }

  async google<T>(
    token: string,
    url: string,
    ctx: string,
    init: { method?: string; body?: unknown } = {},
  ): Promise<T> {
    const res = await fetch(url, {
      method: init.method ?? 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        ...(init.body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });
    const body = (await res.json().catch(() => ({}))) as T & {
      error?: { message?: string; status?: string };
    };
    if (!res.ok) {
      const detail = body.error?.message ?? `HTTP ${res.status}`;
      const errorStatus = body.error?.status ?? '';
      // A refused file is a different story from a bad range or a quota: the
      // account whose token we hold cannot open this spreadsheet at all, and
      // openSpreadsheet may be able to open it with the other account.
      if (
        res.status === 403 ||
        res.status === 404 ||
        errorStatus === 'PERMISSION_DENIED' ||
        errorStatus === 'NOT_FOUND'
      ) {
        throw new SheetsUnavailableError(`Google API error (${ctx}): ${detail}`, 'no-access');
      }
      // The grant itself is no good: only a reconnect fixes that.
      if (res.status === 401 || errorStatus === 'UNAUTHENTICATED') {
        throw new SheetsUnavailableError(
          tokenFailureMessage('invalid_grant', detail, 401),
          'token',
        );
      }
      throw new SheetsUnavailableError(`Google API error (${ctx}): ${detail}`);
    }
    return body;
  }

  // ── OAuth token management ────────────────────────────────────────────────

  async hasScope(
    userId: string,
    scope: string,
    portal: SheetsPortal = 'default',
  ): Promise<boolean> {
    const conn = await this.prisma.googleSheetsConnection.findUnique({
      where: { userId_portal: { userId, portal } },
      select: { scopes: true },
    });
    return Boolean(conn?.scopes.split(/\s+/).includes(scope));
  }

  /**
   * An access token for one portal's account. Also used by GmailService and
   * CvService: one grant covers Sheets, Drive and Gmail for that account.
   */
  async getAccessToken(userId: string, portal: SheetsPortal = 'default'): Promise<string> {
    const key = this.tokenKey(userId, portal);
    const cached = this.accessTokens.get(key);
    if (cached && cached.expiresAt > Date.now()) return cached.token;

    const conn = await this.prisma.googleSheetsConnection.findUnique({
      where: { userId_portal: { userId, portal } },
    });
    if (!conn) throw this.notConnectedError(portal);
    this.requireConfigured(portal);
    const rt = decryptSecret(conn.refreshTokenEncrypted, this.cfg.tokenEncryptionKey!);
    const tokens = await this.tokenRequest(portal, {
      grant_type: 'refresh_token',
      refresh_token: rt,
    });
    this.accessTokens.set(key, {
      token: tokens.access_token,
      expiresAt: Date.now() + (Number(tokens.expires_in ?? 3600) - 60) * 1000,
    });
    return tokens.access_token;
  }

  private requireConfigured(portal: SheetsPortal): void {
    if (!this.cfg.isConfigured(portal)) {
      throw new SheetsUnavailableError(
        `Google Sheets is not configured on the API for ${this.accountLabel(portal)}: set ${this.cfg
          .missing(portal)
          .join(', ')}.`,
        'not-configured',
      );
    }
  }

  private async tokenRequest(
    portal: SheetsPortal,
    params: Record<string, string>,
  ): Promise<{
    access_token: string;
    refresh_token?: string;
    expires_in?: number;
    scope?: string;
    id_token?: string;
  }> {
    const client = this.cfg.client(portal);
    const res = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: client.clientId!,
        client_secret: client.clientSecret!,
        ...params,
      }),
    });
    const body = (await res.json().catch(() => ({}))) as {
      access_token?: string;
      error?: string;
      error_description?: string;
    };
    if (!res.ok || !body.access_token) {
      throw new SheetsUnavailableError(
        tokenFailureMessage(
          body.error,
          body.error_description,
          res.status,
          this.accountLabel(portal),
        ),
        'token',
      );
    }
    return body as { access_token: string };
  }
}

// ── Row helpers ───────────────────────────────────────────────────────────────

export interface Columns {
  phone: number;
  /** The Phone Hunter's column: more numbers for the school, beside `phone`. */
  morePhones: number;
  status: number;
  address: number;
  city: number;
  state: number;
  zip: number;
  email: number;
  school: number;
  website: number;
  facebook: number;
  instagram: number;
  twitter: number;
  linkedin: number;
  youtube: number;
  tiktok: number;
  category: number;
  emailType: number;
  emailSource: number;
  decisionMaker: number;
  contactForm: number;
}

// Columns the email finder adds (header text as written into row 1).
export const FINDER_HEADERS = {
  email: 'email',
  emailType: 'emailType',
  emailSource: 'emailSource',
  decisionMaker: 'decisionMaker',
  contactForm: 'contactForm',
} as const;

/** The Phone Hunter's column, as written into row 1 of every U.S. Conquest tab. */
export const MORE_PHONES_HEADER = MORE_PHONE_NUMBERS_HEADER;

/**
 * Header spellings that mean the Phone Hunter's column. They are kept out of
 * the `phone` fallback below: a tab whose only phone column is morePhoneNumbers
 * must not have its numbers written back over the "another number" column.
 */
const MORE_PHONE_HEADERS = new Set(['morephonenumbers', 'morephones', 'additionalphones']);

export function findColumns(headers: string[]): Columns {
  const exact = (...names: string[]) => headers.findIndex((h) => names.includes(h));
  const first = (...indexes: number[]) => indexes.find((i) => i !== -1) ?? -1;
  const finderOwn = new Set(['emailtype', 'emailsource', 'decisionmaker', 'contactform']);
  return {
    phone: first(
      exact('phonenumber'),
      // `morePhoneNumbers` ends in "phone": it is a different column.
      exact('phone', 'telephone', 'tel', 'phoneno'),
      headers.findIndex((h) => h.includes('phone') && !MORE_PHONE_HEADERS.has(h)),
    ),
    morePhones: first(
      exact('morephonenumbers', 'morephones', 'additionalphones'),
      headers.findIndex((h) => h.includes('more') && h.includes('phone')),
    ),
    status: exact('status'),
    address: first(
      exact('address', 'fulladdress', 'streetaddress'),
      headers.findIndex((h) => h.includes('address') && !h.includes('email')),
    ),
    city: exact('city', 'town'),
    state: exact('state', 'statecode'),
    zip: exact('zip', 'zipcode', 'postalcode', 'postcode'),
    email: first(
      exact('email', 'emailaddress'),
      headers.findIndex((h) => h.includes('email') && !finderOwn.has(h)),
    ),
    school: first(
      exact('schoolname', 'school', 'businessname', 'title', 'name'),
      headers.findIndex((h) => h.includes('school')),
    ),
    website: first(exact('websiteurl', 'website', 'url', 'site', 'web')),
    facebook: first(exact('facebookurl', 'facebook', 'fb')),
    instagram: first(exact('instagramurl', 'instagram', 'ig')),
    twitter: exact('twitterurl', 'twitter', 'xurl'),
    linkedin: exact('linkedinurl', 'linkedin'),
    youtube: exact('youtubeurl', 'youtube'),
    tiktok: exact('tiktokurl', 'tiktok'),
    category: exact('category', 'type', 'style'),
    emailType: exact('emailtype'),
    emailSource: exact('emailsource'),
    decisionMaker: exact('decisionmaker'),
    contactForm: exact('contactform'),
  };
}

/** The row's address, completed with separate city/state/zip columns if present. */
export function rowAddress(row: Row, cols: Columns): string | null {
  let address = cols.address !== -1 ? text(row[cols.address]).trim() : '';
  const lower = address.toLowerCase();
  const extra = [cols.city, cols.state, cols.zip]
    .filter((i) => i !== -1)
    .map((i) => text(row[i]).trim())
    .filter((v) => v && !lower.includes(v.toLowerCase()));
  if (extra.length > 0) address = [address, extra.join(' ')].filter(Boolean).join(', ');
  return address || null;
}

/** First column that is empty in every row (header included). */
export function firstEmptyColumn(rows: Row[], skip: number[] = []): number {
  const width = Math.max(0, ...rows.map((r) => r.length));
  for (let c = 0; c < width; c++) {
    if (!skip.includes(c) && rows.every((r) => !text(r[c]).trim())) return c;
  }
  let c = width;
  while (skip.includes(c)) c++;
  return c;
}

/**
 * "Voicemail, <note>, <sentences>, from: 6672206726, time: 9:45am on a Friday"
 *
 * The sentences are the personalised explanation the task asks for: three
 * lines built from what the school publishes about itself. They sit after the
 * note (the caller's own words) and before the caller/number/time trailer, so
 * the cell still reads as tags first and the row's own facts last.
 */
export function buildCellValue(
  dto: PushCallResultDto,
  localTime: string,
  sentences: readonly string[] = [],
): string {
  const parts: string[] = [dto.orderedTags.join(', ')];
  const note = dto.customNote?.replace(/\s+/g, ' ').trim();
  if (note) parts.push(note);
  const personal = sentences.map((s) => s.replace(/\s+/g, ' ').trim()).filter(Boolean);
  if (personal.length) parts.push(personal.join(' '));
  parts.push(`from: ${stripCountryCode(dto.callerE164)}`, `time: ${localTime}`);
  return parts.join(', ');
}

/**
 * What to tell the user when Google refuses a token request.
 *
 * A refresh token handed to the client that did not issue it comes back as
 * `unauthorized_client` ("Unauthorized"), not `invalid_grant`; a revoked or
 * expired grant is `invalid_grant`. Both mean the same thing in the UI: the
 * stored grant is no good to this client, so reconnect. Anything else is a real
 * failure and keeps Google's own words.
 *
 * `account` names which of the two connections needs reconnecting, e.g.
 * "the Job Portal account (aalkheder94@gmail.com)".
 */
export function tokenFailureMessage(
  error: string | undefined,
  description: string | undefined,
  status: number,
  account?: string,
): string {
  if (error === 'invalid_grant' || error === 'unauthorized_client') {
    const who = account ? `Reconnect ${account} in` : 'Reconnect in';
    return `Google access was revoked, expired, or belongs to a different OAuth client. ${who} Settings → Google Sheets & Gmail.`;
  }
  return `Google token request failed: ${description ?? error ?? status}`;
}

/**
 * The message for a Google connect that picked the wrong account, or null when
 * it is the account the OAuth client is reserved for. Google's consent screen
 * offers every account signed into the browser, so the wrong pick is a slip,
 * not an attack — but it would write another person's Sheets either way.
 */
export function accountMismatchError(
  expected: string | undefined,
  connected: string | null | undefined,
): string | null {
  if (!expected || !connected) return null;
  if (connected.trim().toLowerCase() === expected.trim().toLowerCase()) return null;
  return `That was ${connected}. Connect ${expected} instead: this API uses the Google Cloud project that belongs to it.`;
}

export function text(cell: Cell): string {
  return cell === null || cell === undefined ? '' : String(cell);
}

function emailFromIdToken(idToken: string | undefined): string | null {
  const payload = idToken?.split('.')[1];
  if (!payload) return null;
  try {
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
      email?: string;
    };
    return claims.email ?? null;
  } catch {
    return null;
  }
}
