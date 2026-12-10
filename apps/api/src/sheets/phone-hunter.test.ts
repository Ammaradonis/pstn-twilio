/**
 * Phone Hunter (mode PHONE): the queue rules, the numbers a result comes to,
 * and the morePhoneNumbers column the results are written into.
 */
import { describe, expect, it, vi } from 'vitest';

import type { PrismaService } from '../prisma/prisma.service';
import type { RealtimeService } from '../realtime/realtime.service';
import type { RedisService } from '../redis/redis.service';

import { EmailFinderService, fingerprint, type FinderRowInput } from './email-finder.service';
import { resolveTimeZone } from './sheets-timezone.service';
import { findColumns, type SheetsService } from './sheets.service';
import {
  appendPhones,
  cleanPhoneE164,
  extractPhones,
  limitPhones,
  phoneCountry,
  phoneE164,
  stripCountryCode,
} from './sheets.util';
import { openSpreadsheetAs } from './test-doubles';

// ── the numbers themselves ───────────────────────────────────────────────────

describe('phone numbers in a cell', () => {
  it('reads every number and nothing that only looks like one', () => {
    const cell = '+12056121234, (512) 719-0456; fax 512-719-0000\nZIP 78701-1234 fees $129.00';
    expect(extractPhones(cell)).toEqual(['2056121234', '5127190456', '5127190000']);
    expect(extractPhones('')).toEqual([]);
    expect(extractPhones(null)).toEqual([]);
  });

  it('stores one unambiguous form: E.164', () => {
    expect(cleanPhoneE164('+1 (512) 719-0123')).toBe('+15127190123');
    expect(cleanPhoneE164('512.719.0123')).toBe('+15127190123');
    expect(cleanPhoneE164('020 4572 6501')).toBe('+442045726501');
    expect(cleanPhoneE164('+44 20 4572 6501')).toBe('+442045726501');
    // Two numbers in one value is a list, not a number.
    expect(cleanPhoneE164('+15127190123 and +15127190456')).toBeNull();
    expect(cleanPhoneE164('not a number')).toBeNull();
    expect(phoneCountry('+44 20 4572 6501')).toBe('GB');
    // A UK number written the national way is still British.
    expect(phoneCountry('020 4572 6501')).toBe('GB');
    expect(phoneCountry('(512) 719-0123')).toBe('US');
    expect(phoneE164('5127190123', 'US')).toBe('+15127190123');
    expect(phoneE164('02045726501', 'GB')).toBe('+442045726501');
  });

  it('keeps a hand-typed number when adding found ones', () => {
    expect(appendPhones('', ['+15127190123'])).toBe('+15127190123');
    expect(appendPhones('call the office first', ['+15127190123'])).toBe(
      'call the office first, +15127190123',
    );
    // The same number written differently is not added twice.
    expect(appendPhones('+15127190123', ['(512) 719-0123'])).toBe('+15127190123');
    expect(appendPhones('+15127190123', ['+15127190456'])).toBe('+15127190123, +15127190456');
  });

  it('holds at most ten numbers, and says which were left out', () => {
    const many = Array.from({ length: 13 }, (_, i) => `+1512719${String(1000 + i)}`);
    const { kept, dropped } = limitPhones(many);
    expect(kept).toHaveLength(10);
    expect(dropped).toHaveLength(3);
  });
});

// ── what a result's numbers come to ──────────────────────────────────────────

const base = {
  id: '11111111-1111-4111-8111-111111111111',
  leaseToken: '22222222-2222-4222-8222-222222222222',
  researchComplete: true,
};

function service() {
  const prisma = {
    emailFinderRow: {
      findFirst: vi.fn().mockResolvedValue({
        jobId: 'job-phone',
        input: { title: 'Tiger Dojo', knownPhones: ['+15127190001'] } as FinderRowInput,
        job: {
          userId: 'u1',
          spreadsheetId: 'ss1',
          sheetTitle: 'Texas',
          mode: 'PHONE',
        },
      }),
      findMany: vi.fn().mockResolvedValue([]),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      count: vi.fn().mockResolvedValue(0),
    },
    emailFinderJob: {
      findUnique: vi.fn().mockResolvedValue(null),
      findFirst: vi.fn(),
      updateMany: vi.fn(),
    },
  };
  const realtime = { emailFinderFound: vi.fn() };
  const redis = { client: { set: vi.fn(), get: vi.fn().mockResolvedValue(null) } };
  return {
    prisma,
    realtime,
    finder: new EmailFinderService(
      prisma as unknown as PrismaService,
      {} as SheetsService,
      redis as unknown as RedisService,
      realtime as unknown as RealtimeService,
    ),
  };
}

describe('Phone Hunter results', () => {
  it('keeps the numbers the row did not have, as E.164, and says FOUND', () => {
    const { finder } = service();
    const outcome = finder.phoneOutcome(
      {
        status: 'FOUND',
        phones: ['(512) 719-0123', '+15127190001', '(512) 719-0123', 'junk'],
        notes: 'Found on the site',
      },
      { title: 'Tiger Dojo', knownPhones: ['+15127190001'] } as FinderRowInput,
    );
    expect(outcome.status).toBe('FOUND');
    expect(outcome.phones).toEqual(['+15127190123']);
    expect(outcome.notes).toContain('Found on the site');
  });

  it('reports nothing new as NOT_FOUND with the reason', () => {
    const { finder } = service();
    const outcome = finder.phoneOutcome({ status: 'FOUND', phones: ['+15127190001'] }, {
      title: 'Tiger Dojo',
      knownPhones: ['+15127190001'],
    } as FinderRowInput);
    expect(outcome.status).toBe('NOT_FOUND');
    expect(outcome.phones).toEqual([]);
    expect(outcome.notes).toContain('No number beyond the one already on the row');
  });

  it('keeps a deferred row deferred and a failed one failed', () => {
    const { finder } = service();
    expect(finder.phoneOutcome({ status: 'RETRY', phones: ['+15127190123'] }, null).status).toBe(
      'RETRY',
    );
    expect(finder.phoneOutcome({ status: 'FAILED', phones: null }, null).status).toBe('FAILED');
  });

  it('stores the numbers on the row and announces them, never as an email', async () => {
    const { finder, prisma, realtime } = service();
    // groupBy/status are not part of this path; submit only writes and announces.
    prisma.emailFinderRow.findMany.mockResolvedValue([]);
    await finder.submit([
      {
        ...base,
        status: 'FOUND',
        phones: ['+15127190123', '+15127190456'],
        method: "Found on the site's own tap-to-call link",
      },
    ]);
    const data = prisma.emailFinderRow.updateMany.mock.calls[0]![0].data;
    expect(data.status).toBe('FOUND');
    expect(data.phones).toBe('+15127190123, +15127190456');
    expect(data.email).toBeNull();
    expect(data.emailType).toBeNull();
    expect(realtime.emailFinderFound).toHaveBeenCalledWith('u1', {
      find: expect.objectContaining({
        kind: 'phone',
        phones: ['+15127190123', '+15127190456'],
        email: '',
        school: 'Tiger Dojo',
      }),
    });
  });

  it('writes the numbers into the row the sheet still holds', async () => {
    const sheetRows = [
      ['title', 'phoneNumber', 'morePhoneNumbers'],
      ['Tiger Dojo', '(512) 719-0001', '+15127190099'],
      ['Tiger Dojo', '(512) 719-0001', '+15127190099'],
    ];
    const job = {
      id: 'job-phone',
      userId: 'u1',
      spreadsheetId: 'ss1',
      sheetTitle: 'Texas',
      status: 'RUNNING',
      mode: 'PHONE',
    };
    const cols = findColumns(sheetRows[0]!.map((h) => h.toLowerCase()));
    const prisma = {
      emailFinderJob: { findUnique: vi.fn().mockResolvedValue(job), updateMany: vi.fn() },
      emailFinderRow: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: 'row',
            fingerprint: fingerprint(sheetRows[1]!, cols),
            email: null,
            phones: '+15127190123, +15127190456',
          },
        ]),
        updateMany: vi.fn(),
        count: vi.fn().mockResolvedValue(0),
      },
    };
    const sheets = {
      openSpreadsheet: openSpreadsheetAs(),
      getAccessToken: vi.fn().mockResolvedValue('test'),
      fetchTabs: vi.fn().mockResolvedValue([{ title: 'Texas', sheetId: 1, columnCount: 26 }]),
      fetchRows: vi.fn().mockResolvedValue(sheetRows),
      google: vi.fn().mockResolvedValue({}),
    };
    const finder = new EmailFinderService(
      prisma as unknown as PrismaService,
      sheets as unknown as SheetsService,
      {} as RedisService,
      {} as RealtimeService,
    );
    await finder.flush('job-phone');
    const request = sheets.google.mock.calls[0]![3] as {
      body: { valueInputOption: string; data: { range: string; values: string[][] }[] };
    };
    expect(request.body.valueInputOption).toBe('RAW');
    // Both duplicate rows are written: the sheet is the source of truth.
    expect(request.body.data.map((d) => d.range)).toEqual(["'Texas'!C2", "'Texas'!C3"]);
    // What the cell already held stays first, and nothing is replaced.
    expect(request.body.data[0]!.values).toEqual([['+15127190099, +15127190123, +15127190456']]);
    // A phone job creates no email column.
    expect(request.body.data.some((d) => d.values[0]?.[0] === 'email')).toBe(false);
  });
});

// ── the queue ────────────────────────────────────────────────────────────────

describe('Phone Hunter queue', () => {
  it('queues rows with a title and hands over the numbers they already have', async () => {
    const sheetRows = [
      ['school name', 'address', 'phoneNumber', 'websiteUrl', 'morePhoneNumbers'],
      ['Tiger Dojo', '1 Main St, Austin, TX 78701', '(512) 719-0001', 'tigerdojo.com', ''],
      // Already at the cell's limit: nothing to add.
      [
        'Full House Dojo',
        '2 Main St, Austin, TX 78701',
        '(512) 719-0002',
        'fullhouse.test',
        Array.from({ length: 10 }, (_, i) => `+1512719${String(1000 + i)}`).join(', '),
      ],
      // No name, no site, no social, no phone, no address: nothing to search by.
      ['', '', '', '', ''],
    ];
    const queued: { data: unknown[] }[] = [];
    const prisma = {
      emailFinderJob: {
        upsert: vi.fn().mockResolvedValue({
          id: 'job-phone',
          status: 'RUNNING',
          userId: 'u1',
          spreadsheetId: 'ss1',
          sheetTitle: 'Texas',
          mode: 'PHONE',
        }),
        update: vi.fn(),
        updateMany: vi.fn(),
        findUnique: vi.fn().mockResolvedValue(null),
      },
      emailFinderRow: {
        findMany: vi.fn().mockResolvedValue([]),
        count: vi.fn().mockResolvedValue(0),
        createMany: vi.fn((args: { data: unknown[] }) => {
          queued.push(args);
          return { count: 0 };
        }),
        updateMany: vi.fn(),
        groupBy: vi.fn().mockResolvedValue([]),
      },
    };
    const sheets = {
      openSpreadsheet: openSpreadsheetAs(),
      getAccessToken: vi.fn().mockResolvedValue('test'),
      fetchRows: vi.fn().mockResolvedValue(sheetRows),
      fetchTabs: vi.fn().mockResolvedValue([{ title: 'Texas', sheetId: 1, columnCount: 26 }]),
      google: vi.fn().mockResolvedValue({}),
    };
    const redis = { client: { set: vi.fn(), get: vi.fn().mockResolvedValue(null) } };
    const finder = new EmailFinderService(
      prisma as unknown as PrismaService,
      sheets as unknown as SheetsService,
      redis as unknown as RedisService,
      {} as RealtimeService,
    );
    await finder.start('u1', 'ss1', 'Texas', 'PHONE');
    const rows = queued[0]!.data as { input: FinderRowInput }[];
    // The first row is hunted; the full one and the empty one are not.
    expect(rows).toHaveLength(1);
    const input = rows[0]!.input;
    expect(input.title).toBe('Tiger Dojo');
    expect(input.country).toBe('US');
    // Both the sheet's own number and anything already in the cell are known.
    expect(input.knownPhones).toEqual(['+15127190001']);
    // The skipped rows are reported, so "nothing queued" has a reason.
    expect(redis.client.set).toHaveBeenCalledWith(
      'email-finder:job:job-phone:phone-skips',
      JSON.stringify({ full: 1, nothingToSearch: 0 }),
    );
  });

  it('turning it back on restarts a paused job', async () => {
    const prisma = {
      emailFinderJob: {
        upsert: vi.fn().mockResolvedValue({
          id: 'job-phone',
          // The user turned the switch off before: starting it turns it on.
          status: 'PAUSED',
          userId: 'u1',
          spreadsheetId: 'ss1',
          sheetTitle: 'Texas',
          mode: 'PHONE',
        }),
        update: vi.fn(),
        updateMany: vi.fn(),
        findUnique: vi.fn().mockResolvedValue(null),
      },
      emailFinderRow: {
        findMany: vi.fn().mockResolvedValue([]),
        count: vi.fn().mockResolvedValue(0),
        createMany: vi.fn().mockResolvedValue({ count: 0 }),
        updateMany: vi.fn(),
        groupBy: vi.fn().mockResolvedValue([]),
      },
    };
    const sheets = {
      openSpreadsheet: openSpreadsheetAs(),
      getAccessToken: vi.fn().mockResolvedValue('test'),
      // A header but no rows: the switch can be flipped before there is
      // anything to hunt, and the column still gets created.
      fetchRows: vi.fn().mockResolvedValue([['school name', 'phoneNumber']]),
      fetchTabs: vi.fn().mockResolvedValue([{ title: 'Texas', sheetId: 1, columnCount: 26 }]),
      google: vi.fn().mockResolvedValue({}),
    };
    const redis = { client: { set: vi.fn(), get: vi.fn().mockResolvedValue(null) } };
    const finder = new EmailFinderService(
      prisma as unknown as PrismaService,
      sheets as unknown as SheetsService,
      redis as unknown as RedisService,
      {} as RealtimeService,
    );
    await finder.start('u1', 'ss1', 'Texas', 'PHONE');
    expect(prisma.emailFinderJob.update).toHaveBeenCalledWith({
      where: { id: 'job-phone' },
      data: { status: 'RUNNING', finishedAt: null, note: null },
    });
  });
});

// ── Austria ──────────────────────────────────────────────────────────────────

describe('Vienna numbers', () => {
  it('reads an Austrian number with its country code', () => {
    expect(extractPhones('+43 664 1234567')).toEqual(['06641234567']);
    expect(extractPhones('+43 1 53113')).toEqual(['0153113']);
    // The trunk 0 in brackets is not part of the number.
    expect(extractPhones('+43 (0) 1 53113')).toEqual(['0153113']);
    expect(stripCountryCode('+436641234567')).toBe('06641234567');
  });

  it('stores the same one form as everywhere else: E.164', () => {
    expect(cleanPhoneE164('+43 664 1234567')).toBe('+436641234567');
    expect(cleanPhoneE164('+43 1 53113')).toBe('+43153113');
    expect(phoneE164('06641234567', 'AT')).toBe('+436641234567');
    expect(phoneE164('0153113', 'AT')).toBe('+43153113');
  });

  it('knows an Austrian row from its number, national form included', () => {
    expect(phoneCountry('+43 664 1234567')).toBe('AT');
    expect(phoneCountry('0043 1 53113')).toBe('AT');
    // An Austrian mobile is 0 + 10 digits starting 05/06; no UK number is.
    expect(phoneCountry('0664 1234567')).toBe('AT');
    expect(phoneCountry('020 4572 6501')).toBe('GB');
    expect(phoneCountry('(512) 719-0123')).toBe('US');
    // A NANP area code that begins with the same digits is not Austria.
    expect(phoneCountry('434-555-1234')).toBe('US');
    expect(extractPhones('+14345551234')).toEqual(['4345551234']);
  });

  it('reads a national Austrian number only for a row that says Austria', () => {
    // Vienna landlines are short, so they are not guessed at without the hint.
    expect(extractPhones('01 531 13')).toEqual([]);
    expect(extractPhones('01 531 13', 'AT')).toEqual(['0153113']);
    expect(extractPhones('0664 123 45 67', 'AT')).toEqual(['06641234567']);
    // A German date is not a number, hint or no hint.
    expect(extractPhones('01.03.2026', 'AT')).toEqual([]);
  });

  it('puts a Vienna call in Vienna time, not New York', () => {
    for (const address of ['Breitenfurter Str. 213, 1230 Wien, Austria', '1060 Wien']) {
      expect(resolveTimeZone(address, '+43153113')).toEqual({
        timeZone: 'Europe/Vienna',
        source: 'at',
      });
    }
    // The US path is untouched.
    expect(resolveTimeZone('123 Main St, Springfield, IL 62701', '+12175551234').timeZone).toBe(
      'America/Chicago',
    );
  });
});
