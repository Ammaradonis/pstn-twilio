/**
 * The Google Sheet the Magenta page works from.
 *
 * It is the same sheet dialer the Twilio, BulkVS, SignalWire, VoIP.ms and Telnyx Dial
 * pages use — the same Status column, the same post-call panel — but it works the job
 * portal's own Google account (aalkheder94@gmail.com), so its list and its remembered
 * tab are kept apart from the martial-arts pages'. Which account opens a workbook is
 * the API's decision: the job-portal spreadsheet always uses this one.
 */

import { useCallback, useState } from 'react';

import { readPersistedSpreadsheet } from '../../components/spreadsheet-picker';
import type { DialHistorySource } from '../../lib/dial-history';
import { historyFromCalls } from '../../lib/dial-history';

import { readCalls, toDialHistoryCalls } from './call-log';

/** /magenta is the job portal: its sheets list the job portal's account. */
const PORTAL = 'magenta' as const;

export interface SheetTarget {
  spreadsheetId: string | null;
  spreadsheetName: string | null;
  sheetTitle: string | null;
}

export interface UseSheetTarget extends SheetTarget {
  setSpreadsheet: (id: string, name: string) => void;
  setSheetTitle: (title: string) => void;
}

export function useSheetTarget(): UseSheetTarget {
  const [target, setTarget] = useState<SheetTarget>(() => readPersistedSpreadsheet(PORTAL));

  // The picker persists to localStorage itself; the page only mirrors it so every
  // component on this visit reads the same tab.
  const setSpreadsheet = useCallback((id: string, name: string) => {
    setTarget({ spreadsheetId: id, spreadsheetName: name, sheetTitle: null });
  }, []);

  const setSheetTitle = useCallback((title: string) => {
    setTarget((previous) => ({ ...previous, sheetTitle: title }));
  }, []);

  return { ...target, setSpreadsheet, setSheetTitle };
}

/** Where the shared Dial page reads Recall, the repeat-dial warning and the counters. */
export function magentaHistory(lineE164: string | null): DialHistorySource {
  return historyFromCalls(['magenta', 'calls', lineE164], async () =>
    toDialHistoryCalls(readCalls()),
  );
}
