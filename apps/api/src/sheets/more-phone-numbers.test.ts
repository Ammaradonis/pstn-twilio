/**
 * The morePhoneNumbers column: every tab of "U.S. Conquest" gets it, once, in a
 * column that holds no data. The Phone Hunter writes the school's other numbers
 * there (up to 10 per cell), so the column has to exist before a hunt fills it.
 */
import { describe, expect, it, vi } from 'vitest';

import type { PrismaService } from '../prisma/prisma.service';

import type { SheetsTimezoneService } from './sheets-timezone.service';
import type { SheetsConfig } from './sheets.config';
import { SheetsService } from './sheets.service';
import { columnLetter } from './sheets.util';
import { connectionsPrisma } from './test-doubles';

const TABS = [
  { sheetId: 1, title: 'Texas', columnCount: 26 },
  { sheetId: 2, title: 'Arizona', columnCount: 26 },
  { sheetId: 3, title: 'Empty', columnCount: 26 },
];

/** A1 letters ("D1") to a 0-based column index. */
function columnIndex(a1Cell: string): number {
  const letters = a1Cell.replace(/\d+/g, '');
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

/**
 * Google, answered by the purpose the service names: tab list, spreadsheet
 * name, header row, whole tab, and the write. A write is applied to `pages`, so
 * a second run sees what the first one wrote.
 */
function googleStub(pages: Record<string, string[][]>, name = 'U.S. Conquest') {
  const writes: { range: string; values: string[][] }[] = [];
  const google = vi.fn(
    async (_token: string, url: string, ctx: string, init?: { body?: unknown }) => {
      if (ctx === 'list tabs') return { sheets: TABS.map((t) => ({ properties: t })) };
      if (ctx === 'read spreadsheet name') return { properties: { title: name } };
      if (ctx === 'read U.S. Conquest headers') {
        const ranges = new URL(url).searchParams.getAll('ranges');
        return {
          valueRanges: ranges.map((r) => ({
            values: [pages[r.split('!')[0]!.replace(/'/g, '')]?.[0] ?? []],
          })),
        };
      }
      if (ctx === 'read U.S. Conquest tabs') {
        const ranges = new URL(url).searchParams.getAll('ranges');
        return { valueRanges: ranges.map((r) => ({ values: pages[r.replace(/'/g, '')] ?? [] })) };
      }
      if (ctx === 'add morePhoneNumbers column') {
        const body = init?.body as { data: { range: string; values: string[][] }[] };
        for (const item of body.data) {
          writes.push(item);
          const [tab, cell] = item.range.split('!');
          const title = tab!.replace(/'/g, '');
          const rows = (pages[title] ??= []);
          const header = (rows[0] ??= []);
          header[columnIndex(cell!)] = item.values[0]![0]!;
        }
        return {};
      }
      throw new Error(`unexpected Google call: ${ctx}`);
    },
  );
  return { google, writes };
}

function service(google: ReturnType<typeof googleStub>['google']) {
  const sheets = new SheetsService(
    connectionsPrisma() as unknown as PrismaService,
    { conquestSheetId: 'ss-conquest' } as SheetsConfig,
    {} as SheetsTimezoneService,
  );
  vi.spyOn(sheets, 'getAccessToken').mockResolvedValue('test');
  vi.spyOn(sheets, 'google').mockImplementation(google as never);
  return sheets;
}

describe('morePhoneNumbers on every U.S. Conquest tab', () => {
  it('adds the header to the tabs that lack it and leaves the others alone', async () => {
    const { google, writes } = googleStub({
      // Texas has the column; Arizona does not; Empty has no rows at all.
      Texas: [
        ['school name', 'phoneNumber', 'morePhoneNumbers'],
        ['Tiger Dojo', '5127190001', ''],
      ],
      Arizona: [
        ['school name', 'phoneNumber', 'Status'],
        ['Desert Dojo', '6027190001', 'Called'],
      ],
      Empty: [],
    });
    const result = await service(google).morePhoneNumbersTabs('u1');
    expect(result.spreadsheetName).toBe('U.S. Conquest');
    expect(result.created).toBe(1);
    const texas = result.tabs.find((t) => t.sheetTitle === 'Texas')!;
    expect(texas).toEqual({ sheetTitle: 'Texas', column: 'C', created: false, skipped: null });
    // The first column empty in every row: the tab's own columns are all used.
    expect(writes).toEqual([{ range: "'Arizona'!D1", values: [['morePhoneNumbers']] }]);
    const arizona = result.tabs.find((t) => t.sheetTitle === 'Arizona')!;
    expect(arizona.created).toBe(true);
    expect(arizona.column).toBe('D');
    const empty = result.tabs.find((t) => t.sheetTitle === 'Empty')!;
    expect(empty.created).toBe(false);
    expect(empty.skipped).toBe('the tab has no rows yet');
    // Every tab is reported, in the workbook's own order.
    expect(result.tabs.map((t) => t.sheetTitle)).toEqual(['Texas', 'Arizona', 'Empty']);
  });

  it('is idempotent: the second run finds the column and writes nothing', async () => {
    const pages = {
      Texas: [
        ['school name', 'phoneNumber'],
        ['Tiger Dojo', '5127190001'],
      ],
      Arizona: [
        ['school name', 'phoneNumber'],
        ['Desert Dojo', '6027190001'],
      ],
    };
    const { google, writes } = googleStub(pages);
    const sheets = service(google);
    const first = await sheets.morePhoneNumbersTabs('u1');
    expect(first.created).toBe(2);
    expect(writes.map((w) => w.range)).toEqual(["'Texas'!C1", "'Arizona'!C1"]);
    writes.length = 0;
    const second = await sheets.morePhoneNumbersTabs('u1');
    expect(second.created).toBe(0);
    expect(writes).toEqual([]);
    expect(second.tabs.find((t) => t.sheetTitle === 'Texas')).toEqual({
      sheetTitle: 'Texas',
      column: 'C',
      created: false,
      skipped: null,
    });
  });

  it('extends a tab that has no free column left', async () => {
    // A tab whose whole 26-column grid is in use: the header goes in column AA
    // after the grid is widened (appendColumns), never over a used column.
    const wide = Array.from({ length: 26 }, (_, i) => `h${i}`);
    const pages: Record<string, string[][]> = {
      Texas: [wide, Array.from({ length: 26 }, (_, i) => `v${i}`)],
    };
    const { google, writes } = googleStub(pages);
    const sheets = service(google);
    const append = vi.spyOn(sheets, 'appendColumns').mockResolvedValue(undefined);
    const result = await sheets.morePhoneNumbersTabs('u1');
    expect(writes).toEqual([{ range: "'Texas'!AA1", values: [['morePhoneNumbers']] }]);
    expect(append).toHaveBeenCalledWith('test', 'ss-conquest', 1, 1);
    expect(result.tabs.find((t) => t.sheetTitle === 'Texas')?.column).toBe(columnLetter(26 + 1));
  });
});
