/**
 * The Google Sheet the Magenta page works from.
 *
 * It is the same sheet the Twilio, BulkVS, SignalWire, VoIP.ms and Telnyx Dial pages
 * use — the same spreadsheet, the same tab, the same Status column — and the selection
 * is stored under the same keys, so a tab picked on one Dial page is already picked on
 * the others. That is what makes /magenta a drop-in replacement for the sales workflow
 * rather than a second, empty tool.
 */

import { useCallback, useState } from 'react';

import { readPersistedSpreadsheet } from '../../components/spreadsheet-picker';
import type { DialHistorySource } from '../../lib/dial-history';
import { historyFromCalls } from '../../lib/dial-history';

import { readCalls, toDialHistoryCalls } from './call-log';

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
  const [target, setTarget] = useState<SheetTarget>(() => readPersistedSpreadsheet());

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
