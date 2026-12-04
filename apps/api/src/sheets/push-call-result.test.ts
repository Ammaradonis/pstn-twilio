/**
 * Choosing a status on the Dial page publishes it to the sheet. The sheet is
 * read once per tab and kept, so correcting a status costs one Google request
 * (the write) rather than three reads and a write — which is what made a push
 * take seconds.
 */
import type { PushCallResultDto } from '@pstn-twilio/shared';
import { describe, expect, it, vi } from 'vitest';

import { SheetsService } from './sheets.service';

const TEXAS = [
  ['title', 'address', 'phoneNumber', 'Status', 'email'],
  ['Tiger Dojo', '1 Main St, Austin, TX 78701', '(512) 555-0101', '', ''],
  ['Dragon BJJ', '3 Main St, Austin, TX 78701', '512-555-0102', '', 'info@dojo.com'],
];

function fakePrisma(pushLogs: unknown[] = []) {
  const create = vi.fn(async () => ({}));
  const updateMany = vi.fn(async () => ({ count: 1 }));
  const prisma = {
    googleSheetsConnection: { findUnique: vi.fn(async () => ({ id: 'conn1' })) },
    emailFinderJob: { findMany: vi.fn(async () => []) },
    emailFinderRow: { findMany: vi.fn(async () => []) },
    sheetsPushLog: {
      findMany: vi.fn(async () => pushLogs),
      create,
      updateMany,
    },
    $transaction: vi.fn(async (operations: Promise<unknown>[]) => Promise.all(operations)),
  };
  return { prisma, create, updateMany };
}

function service(rows: unknown[][] = TEXAS) {
  const { prisma, create, updateMany } = fakePrisma();
  const tz = { resolve: vi.fn(async () => ({ timeZone: 'America/Chicago', source: 'zip' })) };
  const svc = new SheetsService(prisma as never, {} as never, tz as never);
  vi.spyOn(svc, 'getAccessToken').mockResolvedValue('token');
  const fetchTabs = vi
    .spyOn(svc, 'fetchTabs')
    .mockResolvedValue([{ sheetId: 1, title: 'Texas', columnCount: 26 }]);
  const fetchRows = vi.spyOn(svc, 'fetchRows').mockResolvedValue(rows as never);
  const google = vi.spyOn(svc, 'google').mockResolvedValue({} as never);
  return { svc, fetchTabs, fetchRows, google, create, updateMany };
}

function dto(orderedTags: PushCallResultDto['orderedTags']): PushCallResultDto {
  return {
    spreadsheetId: 'sheet',
    sheetTitle: 'Texas',
    orderedTags,
    destinationE164: '+15125550101',
    callerE164: '+18776524532',
    callEndedAt: '2026-10-23T14:29:00.000Z',
  };
}

describe('post-call status push', () => {
  it('writes the row it found and records the follow-up', async () => {
    const { svc, google, create } = service();

    const result = await svc.pushCallResult('u1', dto(['Voicemail']));

    expect(result.rowIndex).toBe(2);
    expect(result.cellValue).toContain('Voicemail');
    expect(result.cellValue).toContain('from: 8776524532');
    expect(google).toHaveBeenCalledTimes(1);
    const [, url, , init] = google.mock.calls[0]! as [string, string, string, { body: unknown }];
    expect(url).toContain('values:batchUpdate');
    expect(init.body).toMatchObject({
      valueInputOption: 'RAW',
      data: [
        {
          range: "'Texas'!D2",
          values: [['Voicemail, from: 8776524532, time: 9:29am on a Friday']],
        },
      ],
    });
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('reads the tab once, so re-picking a status costs only the write', async () => {
    const { svc, fetchRows, fetchTabs, google } = service();

    await svc.pushCallResult('u1', dto(['Voicemail']));
    expect(fetchRows).toHaveBeenCalledTimes(1);
    expect(fetchTabs).toHaveBeenCalledTimes(1);

    // Mistake: choose another status. That is the overwrite, and it re-reads
    // nothing.
    await svc.pushCallResult('u1', dto(['Not interested']));
    expect(fetchRows).toHaveBeenCalledTimes(1);
    expect(fetchTabs).toHaveBeenCalledTimes(1);
    expect(google).toHaveBeenCalledTimes(2);
  });

  it('serves the dial list from the same read as the push', async () => {
    const { svc, fetchRows } = service();
    await svc.pushCallResult('u1', dto(['Voicemail']));
    const list = await svc.dialList('u1', 'sheet', 'Texas');

    expect(fetchRows).toHaveBeenCalledTimes(1);
    expect(list.rows.map((row) => row.row)).toEqual([2, 3]);
    // The push patched the cached copy: the dial list shows the new status.
    expect(list.rows[0]!.status).toContain('Voicemail');
  });

  it('adds a Status column once, then writes into it', async () => {
    const withoutStatus = TEXAS.map((row) => row.filter((_, i) => i !== 3));
    const { svc, google, fetchRows } = service(withoutStatus);

    await svc.pushCallResult('u1', dto(['Voicemail']));
    const first = google.mock.calls[0]! as [string, string, string, { body: { data: unknown[] } }];
    // The cell and its header, because the tab had no Status column.
    expect(first[3].body.data).toHaveLength(2);

    await svc.pushCallResult('u1', dto(['Booked a demo']));
    expect(fetchRows).toHaveBeenCalledTimes(1);
    const second = google.mock.calls[1]! as [string, string, string, { body: { data: unknown[] } }];
    expect(second[3].body.data).toHaveLength(1);
    expect(second[3].body.data[0]).toMatchObject({ range: "'Texas'!E2" });
  });

  it('rejects a number that is not in the tab', async () => {
    const { svc, google } = service();
    await expect(
      svc.pushCallResult('u1', {
        ...dto(['Voicemail']),
        destinationE164: '+15125559999',
      }),
    ).rejects.toThrow(/isn't in the phoneNumber column/);
    expect(google).not.toHaveBeenCalled();
  });
});
