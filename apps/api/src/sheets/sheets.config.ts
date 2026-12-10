import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { SheetsPortal } from '@pstn-twilio/shared';

/**
 * Sheets/Gmail settings and the two OAuth clients behind them.
 *
 * A refresh token belongs to the OAuth client that issued it, so each portal has
 * its own client as well as its own account:
 *
 *  - `default` — `GOOGLE_CLOUD_*` (project local-gmail-510114), reserved for
 *    ammar.webalchemist@gmail.com: the martial-arts workbooks, U.S. Conquest,
 *    the UK sheet.
 *  - `magenta` — `GOOGLE_MAGENTA_*`, reserved for aalkheder94@gmail.com: the
 *    /magenta job portal, its workbook, the CV in its Drive and the
 *    job-application emails.
 *
 * Each pair is atomic on purpose: a half-filled block is reported as missing
 * instead of being mixed with the other client's secret, which Google rejects
 * with `invalid_client` and a far less obvious message. A portal whose client is
 * not set stays disconnected and says which variable is missing; it never falls
 * back to the other portal's client, because the token would not work there.
 *
 * Whichever client is in use needs the Sheets, Drive, Gmail and Docs APIs
 * enabled and its redirect URI registered on it. The retired `GOOGLE_CLIENT_*`
 * pair is ignored.
 */
@Injectable()
export class SheetsConfig {
  constructor(private readonly config: ConfigService) {}

  private get(key: string): string | undefined {
    const value = this.config.get<string>(key)?.trim();
    return value ? value : undefined;
  }

  /** Everything about one portal's client, including the env names to fix. */
  client(portal: SheetsPortal): SheetsClient {
    return portal === 'magenta' ? this.magentaClient() : this.defaultClient();
  }

  private defaultClient(): SheetsClient {
    return {
      portal: 'default',
      label: 'Martial Arts',
      purpose: 'Post-call statuses, follow-up emails and U.S. Conquest time zones.',
      clientId: this.get('GOOGLE_CLOUD_CLIENT_ID'),
      clientSecret: this.get('GOOGLE_CLOUD_CLIENT_SECRET'),
      projectId: this.get('GOOGLE_CLOUD_PROJECT'),
      expectedEmail: this.get('GOOGLE_CLOUD_ACCOUNT_EMAIL'),
      redirectUri:
        this.get('GOOGLE_SHEETS_OAUTH_REDIRECT_URI') ??
        `${this.publicApiBaseUrl}/webhooks/google-sheets/oauth/callback`,
      keys: {
        clientId: 'GOOGLE_CLOUD_CLIENT_ID',
        clientSecret: 'GOOGLE_CLOUD_CLIENT_SECRET',
        accountEmail: 'GOOGLE_CLOUD_ACCOUNT_EMAIL',
        redirectUri: 'GOOGLE_SHEETS_OAUTH_REDIRECT_URI',
      },
    };
  }

  private magentaClient(): SheetsClient {
    return {
      portal: 'magenta',
      label: 'Job Portal',
      purpose: 'Job-portal sheets, CV exports and every job-application email.',
      clientId: this.get('GOOGLE_MAGENTA_CLIENT_ID'),
      clientSecret: this.get('GOOGLE_MAGENTA_CLIENT_SECRET'),
      projectId: this.get('GOOGLE_MAGENTA_PROJECT_ID'),
      expectedEmail: this.get('GOOGLE_MAGENTA_ACCOUNT_EMAIL'),
      // Falls back to the shared URI: both clients register the same callback.
      redirectUri:
        this.get('GOOGLE_MAGENTA_SHEETS_OAUTH_REDIRECT_URI') ??
        this.get('GOOGLE_SHEETS_OAUTH_REDIRECT_URI') ??
        `${this.publicApiBaseUrl}/webhooks/google-sheets/oauth/callback`,
      keys: {
        clientId: 'GOOGLE_MAGENTA_CLIENT_ID',
        clientSecret: 'GOOGLE_MAGENTA_CLIENT_SECRET',
        accountEmail: 'GOOGLE_MAGENTA_ACCOUNT_EMAIL',
        redirectUri: 'GOOGLE_MAGENTA_SHEETS_OAUTH_REDIRECT_URI',
      },
    };
  }

  /**
   * The env names this portal still needs; empty when it can connect.
   *
   * The account email is not one of them: it is a guard, not a credential. When
   * it is set a connect that picked another Google account is refused; when it
   * is absent the connect goes through and the account is whatever was chosen on
   * Google's own consent screen. Requiring it would make a deploy that has not
   * added the variable yet unable to connect at all — the opposite of the point.
   */
  missing(portal: SheetsPortal): string[] {
    const client = this.client(portal);
    const required: [string, string | undefined][] = [
      [client.keys.clientId, client.clientId],
      [client.keys.clientSecret, client.clientSecret],
      ['TOKEN_ENCRYPTION_KEY', this.tokenEncryptionKey],
      ['JWT_SECRET', this.stateSigningSecret],
    ];
    return required.filter(([, value]) => !value).map(([name]) => name);
  }

  isConfigured(portal: SheetsPortal): boolean {
    return this.missing(portal).length === 0;
  }

  get tokenEncryptionKey(): string | undefined {
    return this.get('TOKEN_ENCRYPTION_KEY');
  }

  get stateSigningSecret(): string | undefined {
    return this.get('JWT_SECRET');
  }

  get publicApiBaseUrl(): string {
    return (
      this.get('TWILIO_WEBHOOK_BASE_URL') ??
      this.get('PUBLIC_BASE_URL') ??
      'http://localhost:3000'
    ).replace(/\/$/, '');
  }

  get webAppUrl(): string {
    return (this.get('WEB_APP_URL') ?? 'https://app.bestsoftphone.site').replace(/\/$/, '');
  }

  /** The "U.S. Conquest" workbook, used to check and learn city time zones. */
  get conquestSheetId(): string {
    return this.get('US_CONQUEST_SHEET_ID') ?? '1hEen_n9M27n5bjyXpsnaHXpvG7S5eHHmPl6HG2LhRnM';
  }

  /** "The Official UK" workbook: its follow-ups use the UK demo line 02045726501. */
  get ukSheetId(): string {
    return this.get('UK_OFFICIAL_SHEET_ID') ?? '1RmfJeS9wj82LwvpNa5VdKRNwyQChzVyGwzLx31jP3ts';
  }

  /**
   * The job-application workbook ("Dec2026 Vienna Restaurants"): pushes here use
   * the portal's two tags and their three-email sequences with the CV attached,
   * never the martial-arts templates. Every operation on this spreadsheet goes
   * through the magenta account, whatever page asked for it.
   */
  get jobSheetId(): string {
    return this.get('JOB_PORTAL_SHEET_ID') ?? '1laabpcXzoRewSMgwncfRTP4LhFi9-FmiVxKnJqyOvuA';
  }
}

/** One portal's Google OAuth client and the settings page's words for it. */
export interface SheetsClient {
  portal: SheetsPortal;
  /** "Martial Arts" / "Job Portal". */
  label: string;
  /** What this account is for, one line for the Settings page. */
  purpose: string;
  clientId?: string;
  clientSecret?: string;
  projectId?: string;
  /** The account this client is reserved for. */
  expectedEmail?: string;
  redirectUri: string;
  /** The env variable names behind the values above. */
  keys: {
    clientId: string;
    clientSecret: string;
    accountEmail: string;
    redirectUri: string;
  };
}
