import type { ConfigService } from '@nestjs/config';
import {
  pickFollowUpTemplate,
  pushCallResultSchema,
  TAG_EMAIL_TEMPLATE,
  type CallStatusTag,
} from '@pstn-twilio/shared';
import { describe, expect, it } from 'vitest';

import { hasSequence, loadSequence } from './follow-up-sequences';
import { encodeMessage } from './gmail.service';
import { parseUsAddress, resolveTimeZone } from './sheets-timezone.service';
import { SheetsConfig } from './sheets.config';
import { accountMismatchError, buildCellValue, tokenFailureMessage } from './sheets.service';
import {
  a1,
  cellHasPhone,
  cleanPhoneE164,
  columnLetter,
  extractEmail,
  extractEmails,
  formatLocalTime,
  formatStatusTime,
  joinRecipients,
  mergeRecipients,
  nationalDigits,
  phoneCountry,
  sharesRecipient,
  stripCountryCode,
} from './sheets.util';

describe('phone numbers', () => {
  it('drops country codes the way locals write numbers', () => {
    expect(stripCountryCode('+442045726501')).toBe('02045726501');
    expect(stripCountryCode('+16672206726')).toBe('6672206726');
  });

  // The bug that wrote "+10273277198" into the job sheet: an Austrian national
  // number with the trunk 0 read as NANP because it happens to be ten digits.
  it('never reads a national number that starts with 0 as NANP', () => {
    expect(nationalDigits('02732 77198')).toBeNull();
    expect(nationalDigits('02732 77198', 'AT')).toBe('0273277198');
    expect(phoneCountry('02732 77198')).toBe('AT');
    expect(cleanPhoneE164('02732 77198')).toBe('+43273277198');
    expect(cleanPhoneE164('02732 77198', 'AT')).toBe('+43273277198');
  });

  it('reads a 0-prefixed eleven-digit number by the row it is in', () => {
    // 01470060641 is Vienna (01 470060641), not the Isle of Skye.
    expect(cleanPhoneE164('01470060641', 'AT')).toBe('+431470060641');
    expect(cleanPhoneE164('02045726501', 'GB')).toBe('+442045726501');
    expect(phoneCountry('02045726501')).toBe('GB');
  });

  it('lets a spelled-out country code win over the row hint', () => {
    expect(cleanPhoneE164('+1 509 300 4000', 'AT')).toBe('+15093004000');
    expect(cleanPhoneE164('+43 1 53113', 'US')).toBe('+43153113');
    expect(cleanPhoneE164('(205) 555-1234')).toBe('+12055551234');
  });

  it('matches sheet cells in any common format', () => {
    const us = nationalDigits('+12055551234')!;
    for (const cell of [
      '(205) 555-1234',
      '205.555.1234',
      '+1 205-555-1234',
      '1-205-555-1234',
      '2055551234',
    ]) {
      expect(cellHasPhone(cell, us)).toBe(true);
    }
    expect(cellHasPhone('205-555-9999 / 205-555-1234', us)).toBe(true);
    expect(cellHasPhone('205-555-9999', us)).toBe(false);
    expect(cellHasPhone('', us)).toBe(false);

    const uk = nationalDigits('+442045726501')!;
    for (const cell of ['020 4572 6501', '+44 20 4572 6501', '+44 (0)20 4572 6501', '2045726501']) {
      expect(cellHasPhone(cell, uk)).toBe(true);
    }
  });
});

describe('addresses and time zones', () => {
  it('parses common one-line formats', () => {
    expect(parseUsAddress('123 Main St, Springfield, IL 62701')).toEqual({
      city: 'Springfield',
      stateCode: 'IL',
      zip: '62701',
    });
    expect(parseUsAddress('55 Gulf Breeze Pkwy, Pensacola, Florida 32501, USA')).toEqual({
      city: 'Pensacola',
      stateCode: 'FL',
      zip: '32501',
    });
    expect(parseUsAddress('Nashville, TN')).toEqual({
      city: 'Nashville',
      stateCode: 'TN',
      zip: null,
    });
    expect(parseUsAddress('10 Oak Ct, El Paso, TX, 79901-1234')).toMatchObject({
      stateCode: 'TX',
      zip: '79901',
    });
    expect(parseUsAddress('Springfield IL 62701')).toMatchObject({
      city: 'Springfield',
      stateCode: 'IL',
    });
  });

  it('resolves split states by ZIP', () => {
    const cases: [string, string][] = [
      ['1 Main St, Pensacola, FL 32501', 'America/Chicago'],
      ['1 Main St, Tallahassee, FL 32301', 'America/New_York'],
      ['1 Main St, Port St. Joe, FL 32456', 'America/New_York'],
      ['1 Main St, El Paso, TX 79901', 'America/Denver'],
      ['1 Main St, Hammond, IN 46320', 'America/Chicago'],
      ['1 Main St, Knoxville, TN 37902', 'America/New_York'],
      ['1 Main St, Nashville, TN 37201', 'America/Chicago'],
      ['1 Main St, Paducah, KY 42001', 'America/Chicago'],
      ['1 Main St, Ontario, OR 97914', 'America/Boise'],
      ['1 Main St, Window Rock, AZ 86515', 'America/Denver'],
      ['1 Main St, Phoenix, AZ 85001', 'America/Phoenix'],
    ];
    for (const [address, zone] of cases) {
      expect(resolveTimeZone(address, '+15555550100')).toEqual({ timeZone: zone, source: 'zip' });
    }
  });

  it('falls back to learned cities, known cities, then the state', () => {
    expect(resolveTimeZone('Pensacola, FL', '+1')).toEqual({
      timeZone: 'America/Chicago',
      source: 'city',
    });
    expect(resolveTimeZone('Destin, FL', '+1', { 'destin,fl': 'America/Chicago' }).source).toBe(
      'city',
    );
    expect(resolveTimeZone('Dallas, TX', '+1').source).toBe('guess');
    expect(resolveTimeZone('Denver, CO', '+1')).toEqual({
      timeZone: 'America/Denver',
      source: 'state',
    });
    expect(resolveTimeZone(null, '+442045726501')).toEqual({
      timeZone: 'Europe/London',
      source: 'uk',
    });
  });

  it('formats their local time across the clock changes', () => {
    // UK clocks go back 2026-10-25, US clocks 2026-11-01.
    expect(formatLocalTime(new Date('2026-10-24T16:45:00Z'), 'Europe/London')).toBe('5:45pm');
    expect(formatLocalTime(new Date('2026-10-26T17:45:00Z'), 'Europe/London')).toBe('5:45pm');
    expect(formatLocalTime(new Date('2026-10-31T14:45:00Z'), 'America/Chicago')).toBe('9:45am');
    expect(formatLocalTime(new Date('2026-11-02T15:45:00Z'), 'America/Chicago')).toBe('9:45am');
    expect(formatLocalTime(new Date('2026-07-01T16:45:00Z'), 'America/Phoenix')).toBe('9:45am');
    expect(formatLocalTime(new Date('2026-07-01T00:05:00Z'), 'America/New_York')).toBe('8:05pm');
  });

  it('reads the clock the Austrian way, 24 hours, without touching the others', () => {
    // Vienna is UTC+2 in summer, +1 in winter: 15:45Z and 16:45Z are 17:45 local.
    expect(formatLocalTime(new Date('2026-10-24T15:45:00Z'), 'Europe/Vienna')).toBe('17:45');
    expect(formatLocalTime(new Date('2026-12-01T16:45:00Z'), 'Europe/Vienna')).toBe('17:45');
    // Midnight is 00:00, never 24:00.
    expect(formatLocalTime(new Date('2026-12-01T23:05:00Z'), 'Europe/Vienna')).toBe('00:05');
    expect(formatStatusTime(new Date('2026-10-24T15:45:00Z'), 'Europe/Vienna')).toBe(
      '17:45 am Samstag',
    );
    // The US and UK keep the shape their readers expect.
    expect(formatLocalTime(new Date('2026-10-24T16:45:00Z'), 'Europe/London')).toBe('5:45pm');
  });

  it('formats status time with weekday', () => {
    // 2026-10-25 is a Sunday (17:40 UTC is 5:40pm London GMT after DST ends)
    expect(formatStatusTime(new Date('2026-10-25T17:40:00Z'), 'Europe/London')).toBe(
      '5:40pm on a Sunday',
    );
    // 2026-10-03 02:29 UTC is 2026-10-02 21:29 CDT (Friday 9:29pm Chicago)
    expect(formatStatusTime(new Date('2026-10-03T02:29:00Z'), 'America/Chicago')).toBe(
      '9:29pm on a Friday',
    );
  });
});

describe('status cell', () => {
  const base = {
    spreadsheetId: 's',
    sheetTitle: 'Texas',
    destinationE164: '+12055551234',
    callEndedAt: '2026-09-30T14:45:00Z',
  };

  it('matches the requested format without country codes and with weekday', () => {
    expect(
      buildCellValue(
        { ...base, orderedTags: ['Voicemail', 'Not interested'], callerE164: '+442045726501' },
        '5:40pm on a Sunday',
      ),
    ).toBe('Voicemail, Not interested, from: 02045726501, time: 5:40pm on a Sunday');
    expect(
      buildCellValue(
        {
          ...base,
          orderedTags: ['Has a receptionist'],
          customNote: '  owner is Coach Mike,\n call after 4  ',
          callerE164: '+16672206726',
        },
        '9:29pm on a Friday',
      ),
    ).toBe(
      'Has a receptionist, owner is Coach Mike, call after 4, from: 6672206726, time: 9:29pm on a Friday',
    );
  });

  it('puts the personalised sentences before the caller and time trailer', () => {
    const cell = buildCellValue(
      {
        ...base,
        orderedTags: ['Voicemail'],
        customNote: 'rang twice',
        callerE164: '+16672206726',
      },
      '9:29pm on a Friday',
      [
        'I rang on Tuesday, right around your kids karate class, so this note is shorter than the voicemail.',
        'You have taught karate since 1998; the calls that arrive mid-class are the ones that book.',
      ],
    );
    expect(cell).toBe(
      'Voicemail, rang twice, ' +
        'I rang on Tuesday, right around your kids karate class, so this note is shorter than the voicemail. ' +
        'You have taught karate since 1998; the calls that arrive mid-class are the ones that book., ' +
        'from: 6672206726, time: 9:29pm on a Friday',
    );
    // No sentences, no extra comma: pushing without a profile reads as before.
    expect(
      buildCellValue(
        { ...base, orderedTags: ['Voicemail'], callerE164: '+16672206726' },
        '9:29pm on a Friday',
      ),
    ).toBe('Voicemail, from: 6672206726, time: 9:29pm on a Friday');
  });

  it('builds quoted A1 ranges', () => {
    expect(a1('New York', 'AB12')).toBe("'New York'!AB12");
    expect(a1("O'Fallon")).toBe("'O''Fallon'");
    expect(columnLetter(1)).toBe('A');
    expect(columnLetter(28)).toBe('AB');
  });

  it('finds an email in a cell', () => {
    expect(extractEmail('mailto: Info@TigerDojo.com ')).toBe('Info@TigerDojo.com');
    expect(extractEmail('n/a')).toBeNull();
  });

  it('finds every email in a cell, each once', () => {
    expect(
      extractEmails('info@dojo.com, Owner@Gmail.com; INFO@dojo.com and kids@dojo.com.'),
    ).toEqual(['info@dojo.com', 'Owner@Gmail.com', 'kids@dojo.com']);
    expect(extractEmails('')).toEqual([]);
    expect(extractEmails(null)).toEqual([]);
    expect(joinRecipients(['a@x.com', 'b@y.com'])).toBe('a@x.com, b@y.com');
    expect(joinRecipients([])).toBeNull();
  });

  it('merges and compares recipient lists', () => {
    expect(mergeRecipients(['a@x.com'], ['A@x.com', 'b@y.com'])).toEqual(['a@x.com', 'b@y.com']);
    expect(sharesRecipient('a@x.com, b@y.com', ['B@Y.com'])).toBe(true);
    expect(sharesRecipient('a@x.com', ['xa@x.com'])).toBe(false);
    expect(sharesRecipient(null, ['a@x.com'])).toBe(false);
  });
});

describe('follow-up email choice', () => {
  it('uses the first selected tag that sends email', () => {
    expect(pickFollowUpTemplate(['Voicemail', 'Not interested'])).toMatchObject({
      template: 'voicemail',
    });
    expect(pickFollowUpTemplate(['Not interested', 'Voicemail'])).toMatchObject({
      template: 'not-interested',
    });
    expect(pickFollowUpTemplate(['Not available', 'Has a receptionist'])).toMatchObject({
      template: 'has-receptionist',
    });
  });

  it('sends nothing for demos or non-email statuses', () => {
    expect(pickFollowUpTemplate(['Voicemail', 'Booked a demo']).template).toBeNull();
    expect(pickFollowUpTemplate(['Handles calls himself', 'Not available']).template).toBeNull();
  });

  it('keeps selection order and drops repeats', () => {
    const parsed = pushCallResultSchema.parse({
      spreadsheetId: 's',
      sheetTitle: 'Texas',
      orderedTags: ['Rang out', 'Voicemail', 'Rang out'],
      destinationE164: '+12055551234',
      callerE164: '+16672206726',
      callEndedAt: '2026-09-30T14:45:00.000Z',
    });
    expect(parsed.orderedTags).toEqual(['Rang out', 'Voicemail']);
    expect(() =>
      pushCallResultSchema.parse({
        ...parsed,
        orderedTags: ['Made up'] as unknown as CallStatusTag[],
      }),
    ).toThrow();
  });
});

describe('email templates', () => {
  it('has a 6-email sequence for every emailing status', () => {
    for (const name of Object.values(TAG_EMAIL_TEMPLATE)) {
      expect(hasSequence(name), name).toBe(true);
      expect(loadSequence(name), name).toHaveLength(6);
    }
  });

  it('encodes a UTF-8 subject', () => {
    const raw = Buffer.from(encodeMessage('a@b.co', 'Hi — there', 'Body'), 'base64url').toString();
    expect(raw).toContain('Subject: =?UTF-8?B?');
    expect(() => encodeMessage('a@b.co\r\nBcc: x@y.z', 's', 'b')).toThrow();
  });

  it('sends one email to every recipient: the first in To, the rest in Bcc', () => {
    const raw = Buffer.from(
      encodeMessage('info@dojo.com, owner@gmail.com, kids@dojo.com', 's', 'b'),
      'base64url',
    ).toString();
    // Nobody sees who else got it.
    expect(raw).toContain('To: info@dojo.com\r\nBcc: owner@gmail.com, kids@dojo.com\r\n');
    expect(
      Buffer.from(encodeMessage('info@dojo.com', 's', 'b'), 'base64url').toString(),
    ).not.toContain('Bcc:');
    expect(() => encodeMessage('info@dojo.com, Bcc x@y.z', 's', 'b')).toThrow();
    expect(() => encodeMessage('"Boss" <owner@gmail.com>', 's', 'b')).toThrow();
    expect(() => encodeMessage('', 's', 'b')).toThrow();
  });
});

describe('Sheets OAuth clients', () => {
  const configWith = (env: Record<string, string>) =>
    new SheetsConfig({ get: (key: string) => env[key] } as unknown as ConfigService);

  it('gives each portal its own client instead of switching the whole app', () => {
    const cfg = configWith({
      GOOGLE_CLOUD_CLIENT_ID: 'martial-client',
      GOOGLE_CLOUD_CLIENT_SECRET: 'martial-secret',
      GOOGLE_CLOUD_ACCOUNT_EMAIL: 'ammar.webalchemist@gmail.com',
      GOOGLE_MAGENTA_PROJECT_ID: 'magenta-softphone',
      GOOGLE_MAGENTA_CLIENT_ID: 'job-client',
      GOOGLE_MAGENTA_CLIENT_SECRET: 'job-secret',
      GOOGLE_MAGENTA_ACCOUNT_EMAIL: 'aalkheder94@gmail.com',
      GOOGLE_MAGENTA_SHEETS_OAUTH_REDIRECT_URI:
        'https://api.bestsoftphone.site/webhooks/google-sheets/oauth/callback',
      TOKEN_ENCRYPTION_KEY: 'k',
      JWT_SECRET: 'j',
    });

    // The martial-arts account keeps its own project: connecting the job portal
    // must not take it over (that is what lost the first account's token).
    expect(cfg.client('default')).toMatchObject({
      label: 'Martial Arts',
      clientId: 'martial-client',
      clientSecret: 'martial-secret',
      expectedEmail: 'ammar.webalchemist@gmail.com',
    });
    expect(cfg.client('magenta')).toMatchObject({
      label: 'Job Portal',
      clientId: 'job-client',
      clientSecret: 'job-secret',
      projectId: 'magenta-softphone',
      expectedEmail: 'aalkheder94@gmail.com',
    });
    expect(cfg.isConfigured('default')).toBe(true);
    expect(cfg.isConfigured('magenta')).toBe(true);
  });

  it('uses GOOGLE_CLOUD_CLIENT_*, never the retired GOOGLE_CLIENT_* pair', () => {
    const cfg = configWith({
      GOOGLE_CLIENT_ID: 'calendar-client',
      GOOGLE_CLIENT_SECRET: 'calendar-secret',
      TOKEN_ENCRYPTION_KEY: 'k',
      JWT_SECRET: 'j',
    });
    expect(cfg.client('default').clientId).toBeUndefined();
    expect(cfg.missing('default')).toEqual([
      'GOOGLE_CLOUD_CLIENT_ID',
      'GOOGLE_CLOUD_CLIENT_SECRET',
    ]);
    expect(cfg.isConfigured('default')).toBe(false);
  });

  // The account email is a guard, not a credential: a deploy that has not added
  // it yet must still be able to connect (and then be told which account to use).
  it('connects without the account email, and refuses the wrong account once it is set', () => {
    const cfg = configWith({
      GOOGLE_CLOUD_CLIENT_ID: 'martial-client',
      GOOGLE_CLOUD_CLIENT_SECRET: 'martial-secret',
      TOKEN_ENCRYPTION_KEY: 'k',
      JWT_SECRET: 'j',
    });
    expect(cfg.isConfigured('default')).toBe(true);
    expect(cfg.client('default').expectedEmail).toBeUndefined();
    expect(
      accountMismatchError(cfg.client('default').expectedEmail, 'anyone@gmail.com'),
    ).toBeNull();
  });

  it('is ready once its own client is set, with the shared callback', () => {
    const cfg = configWith({
      GOOGLE_CLOUD_CLIENT_ID: 'sheets-client',
      GOOGLE_CLOUD_CLIENT_SECRET: 'sheets-secret',
      GOOGLE_CLOUD_ACCOUNT_EMAIL: 'ammar.webalchemist@gmail.com',
      TOKEN_ENCRYPTION_KEY: 'k',
      JWT_SECRET: 'j',
      TWILIO_WEBHOOK_BASE_URL: 'https://api.bestsoftphone.site/',
    });
    expect(cfg.isConfigured('default')).toBe(true);
    expect(cfg.client('default').clientId).toBe('sheets-client');
    expect(cfg.client('default').redirectUri).toBe(
      'https://api.bestsoftphone.site/webhooks/google-sheets/oauth/callback',
    );
  });

  // A magenta id paired with the old secret is the one misconfiguration Google
  // only reports as invalid_client, so the pair must never be mixed.
  it('reports a half-filled magenta block instead of borrowing the other secret', () => {
    const cfg = configWith({
      GOOGLE_CLOUD_CLIENT_ID: 'martial-client',
      GOOGLE_CLOUD_CLIENT_SECRET: 'martial-secret',
      GOOGLE_CLOUD_ACCOUNT_EMAIL: 'ammar.webalchemist@gmail.com',
      GOOGLE_MAGENTA_CLIENT_ID: 'job-client',
      GOOGLE_MAGENTA_ACCOUNT_EMAIL: 'aalkheder94@gmail.com',
      TOKEN_ENCRYPTION_KEY: 'k',
      JWT_SECRET: 'j',
    });
    expect(cfg.client('magenta').clientId).toBe('job-client');
    expect(cfg.client('magenta').clientSecret).toBeUndefined();
    expect(cfg.missing('magenta')).toEqual(['GOOGLE_MAGENTA_CLIENT_SECRET']);
    expect(cfg.isConfigured('magenta')).toBe(false);
    // The default account is untouched by the half-filled job-portal block.
    expect(cfg.isConfigured('default')).toBe(true);
  });

  it('leaves the job portal unconnected when its block is empty', () => {
    const cfg = configWith({
      GOOGLE_CLOUD_CLIENT_ID: 'martial-client',
      GOOGLE_CLOUD_CLIENT_SECRET: 'martial-secret',
      GOOGLE_CLOUD_ACCOUNT_EMAIL: 'ammar.webalchemist@gmail.com',
      TOKEN_ENCRYPTION_KEY: 'k',
      JWT_SECRET: 'j',
    });
    expect(cfg.isConfigured('default')).toBe(true);
    expect(cfg.isConfigured('magenta')).toBe(false);
    expect(cfg.missing('magenta')).toContain('GOOGLE_MAGENTA_CLIENT_ID');
    expect(cfg.client('magenta').expectedEmail).toBeUndefined();
  });

  it('refuses a connect that picked another Google account', () => {
    expect(accountMismatchError('aalkheder94@gmail.com', 'aalkheder94@gmail.com')).toBeNull();
    expect(accountMismatchError('Aalkheder94@Gmail.com', 'aalkheder94@gmail.com')).toBeNull();
    // Nothing to compare against: Google did not return an email, or none is pinned.
    expect(accountMismatchError(undefined, 'someone@gmail.com')).toBeNull();
    expect(accountMismatchError('aalkheder94@gmail.com', null)).toBeNull();
    expect(accountMismatchError('aalkheder94@gmail.com', 'ammar.webalchemist@gmail.com')).toBe(
      'That was ammar.webalchemist@gmail.com. Connect aalkheder94@gmail.com instead: this API uses the Google Cloud project that belongs to it.',
    );
  });

  // The trap that cost a reconnect: a refresh token presented to the client that
  // did not issue it is unauthorized_client, which is not invalid_grant.
  it('asks for a reconnect on both of the grant failures Google returns', () => {
    const reconnect =
      'Google access was revoked, expired, or belongs to a different OAuth client. Reconnect in Settings → Google Sheets & Gmail.';
    expect(tokenFailureMessage('unauthorized_client', 'Unauthorized', 401)).toBe(reconnect);
    expect(tokenFailureMessage('invalid_grant', 'Bad Request', 400)).toBe(reconnect);
    // With two connections, the message names the one to reconnect.
    expect(
      tokenFailureMessage(
        'invalid_grant',
        'Bad Request',
        400,
        'the Job Portal account (aalkheder94@gmail.com)',
      ),
    ).toBe(
      'Google access was revoked, expired, or belongs to a different OAuth client. Reconnect the Job Portal account (aalkheder94@gmail.com) in Settings → Google Sheets & Gmail.',
    );
    expect(tokenFailureMessage('invalid_client', 'Unauthorized', 401)).toBe(
      'Google token request failed: Unauthorized',
    );
    expect(tokenFailureMessage(undefined, undefined, 503)).toBe('Google token request failed: 503');
  });
});

describe('voicemail not set up status', () => {
  it('writes the full label and sends its own template', () => {
    const tag = "Rang out but voicemail box hasn't been set up yet";
    expect(pickFollowUpTemplate([tag])).toMatchObject({ template: 'voicemail-not-set-up' });
    // Picked before plain "Rang out", it decides the email.
    expect(pickFollowUpTemplate([tag, 'Rang out'])).toMatchObject({
      template: 'voicemail-not-set-up',
    });
    const [first] = loadSequence('voicemail-not-set-up');
    expect(first!.subject).toBe('your voicemail box isnt set up yet');
    expect(first!.body).toContain('the voicemail box hasnt been set up yet');
  });
});
