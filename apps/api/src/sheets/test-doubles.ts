/**
 * Test doubles for the two Google accounts.
 *
 * Not named `*.test.ts`, so vitest does not collect it as a suite: it is the
 * shared furniture of the sheets tests, where a stub has to answer for both
 * `getAccessToken(user, portal)` and `openSpreadsheet(user, id, probe)` now that
 * each portal has its own token.
 */

import type { SheetsPortal } from '@pstn-twilio/shared';

import type { SheetsService } from './sheets.service';

/** The shape `openSpreadsheet` returns, for a spreadsheet the account can open. */
export interface OpenedSpreadsheet<T> {
  portal: SheetsPortal;
  token: string;
  connection: { id: string; portal: string };
  result: T;
}

/**
 * `openSpreadsheet` for a stub: it runs the probe with the stub's token and
 * reports the account as able to open everything. `onProbe` lets a test observe
 * which spreadsheet was opened.
 */
export function openSpreadsheetAs(
  portal: SheetsPortal = 'default',
  token = 'test-token',
  onProbe?: (userId: string, spreadsheetId: string) => void,
): SheetsService['openSpreadsheet'] {
  return async <T>(
    userId: string,
    spreadsheetId: string,
    probe: (t: string) => Promise<T>,
  ): Promise<OpenedSpreadsheet<T>> => {
    onProbe?.(userId, spreadsheetId);
    return {
      portal,
      token,
      connection: { id: 'conn1', portal },
      result: await probe(token),
    };
  };
}

/**
 * A Prisma double that answers only what SheetsService asks about connections:
 * one row for `portal`, or none when it is null.
 */
export function connectionsPrisma(portal: SheetsPortal | null = 'default') {
  const row = portal ? { id: 'conn1', portal, googleEmail: 'owner@example.com' } : null;
  return {
    googleSheetsConnection: {
      findUnique: async () => row,
      findMany: async () => (row ? [row] : []),
      upsert: async () => row,
      delete: async () => row,
    },
  };
}
