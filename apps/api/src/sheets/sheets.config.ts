import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

/**
 * Sheets/Gmail settings, and one of two OAuth clients:
 *
 *  - `GOOGLE_MAGENTA_*` — the dedicated project on aalkheder94@gmail.com. Set
 *    either half of its pair and it is the client behind every Sheet write,
 *    Gmail send and Docs read.
 *  - `GOOGLE_CLOUD_*` — the original project (local-gmail-510114), used when
 *    the magenta block is empty.
 *
 * The magenta pair is atomic on purpose: a half-filled block is reported as
 * missing instead of being mixed with the other client's secret, which Google
 * rejects with `invalid_client` and a far less obvious message. A refresh token
 * belongs to the client that issued it, so switching clients costs exactly one
 * reconnect in Settings → Google Sheets & Gmail.
 *
 * Whichever client is in use needs the Sheets, Drive, Gmail and Docs APIs
 * enabled and the redirect URI below registered on it. The retired
 * `GOOGLE_CLIENT_*` pair is ignored.
 */
@Injectable()
export class SheetsConfig {
  constructor(private readonly config: ConfigService) {}

  private get(key: string): string | undefined {
    const value = this.config.get<string>(key)?.trim();
    return value ? value : undefined;
  }

  /** True once the dedicated magenta project has been half or fully filled in. */
  get usesMagentaClient(): boolean {
    return Boolean(
      this.get('GOOGLE_MAGENTA_CLIENT_ID') || this.get('GOOGLE_MAGENTA_CLIENT_SECRET'),
    );
  }

  /** Which client the app is talking to; /sheets/status reports it. */
  get clientName(): 'magenta' | 'default' {
    return this.usesMagentaClient ? 'magenta' : 'default';
  }

  get googleProjectId(): string | undefined {
    return this.usesMagentaClient
      ? this.get('GOOGLE_MAGENTA_PROJECT_ID')
      : this.get('GOOGLE_CLOUD_PROJECT');
  }

  get googleClientId(): string | undefined {
    return this.usesMagentaClient
      ? this.get('GOOGLE_MAGENTA_CLIENT_ID')
      : this.get('GOOGLE_CLOUD_CLIENT_ID');
  }

  get googleClientSecret(): string | undefined {
    return this.usesMagentaClient
      ? this.get('GOOGLE_MAGENTA_CLIENT_SECRET')
      : this.get('GOOGLE_CLOUD_CLIENT_SECRET');
  }

  /**
   * The Google account the magenta client may connect. A guard, not a default:
   * the account is always the one chosen on Google's own consent screen, and a
   * connect that picks a different account is refused rather than quietly
   * writing the wrong person's Sheets.
   */
  get googleAccountEmail(): string | undefined {
    return this.get('GOOGLE_MAGENTA_ACCOUNT_EMAIL');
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

  // Under /webhooks so it sits outside the /api prefix and the JWT guard,
  // like the Calendar callback.
  get oauthRedirectUri(): string {
    return (
      this.get('GOOGLE_MAGENTA_SHEETS_OAUTH_REDIRECT_URI') ??
      this.get('GOOGLE_SHEETS_OAUTH_REDIRECT_URI') ??
      `${this.publicApiBaseUrl}/webhooks/google-sheets/oauth/callback`
    );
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
   * never the martial-arts templates.
   */
  get jobSheetId(): string {
    return this.get('JOB_PORTAL_SHEET_ID') ?? '1laabpcXzoRewSMgwncfRTP4LhFi9-FmiVxKnJqyOvuA';
  }

  /** API settings that still need to be set; empty when ready. */
  missing(): string[] {
    const required: [string, string | undefined][] = [
      [this.clientIdKey, this.googleClientId],
      [this.clientSecretKey, this.googleClientSecret],
      ['TOKEN_ENCRYPTION_KEY', this.tokenEncryptionKey],
      ['JWT_SECRET', this.stateSigningSecret],
    ];
    return required.filter(([, value]) => !value).map(([name]) => name);
  }

  /** The env var names this client reads, so an error names the one to fix. */
  private get clientIdKey(): string {
    return this.usesMagentaClient ? 'GOOGLE_MAGENTA_CLIENT_ID' : 'GOOGLE_CLOUD_CLIENT_ID';
  }

  private get clientSecretKey(): string {
    return this.usesMagentaClient ? 'GOOGLE_MAGENTA_CLIENT_SECRET' : 'GOOGLE_CLOUD_CLIENT_SECRET';
  }

  isConfigured(): boolean {
    return this.missing().length === 0;
  }
}
