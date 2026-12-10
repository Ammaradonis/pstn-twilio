import { useQuery } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';

import { dialableFromCell } from '../../components/sheet-dialer';
import { SpreadsheetPicker } from '../../components/spreadsheet-picker';
import { api } from '../../lib/api-client';
import { formatPhone } from '../../lib/format';
import { useSheetTarget } from '../lib/sheets';

/**
 * Contacts: the leads of the selected sheet tab, searchable.
 *
 * It reads the same tab the Dial page's sheet dialer walks, so "call this one next"
 * never means copying a number between two tools. Dialling goes through the Dial page
 * on purpose: that is where the call session, the estimate and the status row live.
 */
export function MagentaContactsPage() {
  const target = useSheetTarget();
  const [search, setSearch] = useState('');
  const enabled = Boolean(target.spreadsheetId && target.sheetTitle);

  const list = useQuery({
    queryKey: ['sheets', 'dial-list', target.spreadsheetId, target.sheetTitle],
    queryFn: () => api.sheets.dialList(target.spreadsheetId!, target.sheetTitle!),
    enabled,
    staleTime: 5 * 60_000,
    refetchOnWindowFocus: false,
  });

  const rows = useMemo(() => {
    const all = (list.data?.rows ?? []).map((row) => ({
      ...row,
      e164: dialableFromCell(row.phone, 'AT'),
    }));
    const needle = search.trim().toLowerCase();
    if (!needle) return all;
    return all.filter(
      (row) =>
        row.name.toLowerCase().includes(needle) ||
        row.phone.toLowerCase().includes(needle) ||
        (row.e164 ?? '').includes(needle) ||
        row.status.toLowerCase().includes(needle),
    );
  }, [list.data, search]);

  return (
    <section className="space-y-4">
      <header>
        <h1 className="text-2xl font-semibold">Contacts</h1>
        <p className="mt-1 text-sm text-slate-600">
          Every number in the selected sheet tab. Tap one to put it on the Dial page with the sheet
          row and the post-call status panel already in place.
        </p>
      </header>

      <div className="space-y-2 rounded border border-slate-200 bg-white p-4">
        <h2 className="text-sm font-semibold text-slate-700">Sheet target</h2>
        <SpreadsheetPicker
          spreadsheetId={target.spreadsheetId}
          sheetTitle={target.sheetTitle}
          portal="magenta"
          onSpreadsheetChange={target.setSpreadsheet}
          onSheetTitleChange={target.setSheetTitle}
        />
      </div>

      {!enabled && (
        <p className="rounded border border-slate-200 bg-white p-4 text-sm text-slate-600">
          Pick a spreadsheet and a tab above to list the numbers in it.
        </p>
      )}

      {enabled && (
        <div className="rounded border border-slate-200 bg-white p-4">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h2 className="text-sm font-semibold text-slate-700">
              {target.sheetTitle} · <span className="font-normal">{rows.length} shown</span>
            </h2>
            {list.data && (
              <span className="text-xs text-slate-500">
                {list.data.rows.length.toLocaleString()} rows
                {list.data.phoneColumn ? `, phone in column ${list.data.phoneColumn}` : ''}
              </span>
            )}
          </div>
          <input
            type="search"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder="Search name, number or status"
            aria-label="Search contacts"
            className="mt-3 w-full rounded border border-slate-300 px-3 py-2 text-sm focus:border-slate-500 focus:outline-none"
          />

          {list.isLoading && <p className="mt-3 text-sm text-slate-500">Loading contacts…</p>}
          {list.isError && (
            <p role="alert" className="mt-3 text-sm text-rose-700">
              Could not load the sheet:{' '}
              {list.error instanceof Error ? list.error.message : String(list.error)}
            </p>
          )}
          {list.data && list.data.phoneColumn === null && (
            <p role="alert" className="mt-3 text-sm text-amber-800">
              Row 1 of {target.sheetTitle} has no phone column (for example
              &quot;phoneNumber&quot;).
            </p>
          )}

          {rows.length > 0 && (
            <ul className="mt-3 divide-y divide-slate-100">
              {rows.map((row) => (
                <li key={row.row} className="flex items-center gap-3 py-2">
                  <span className="w-10 shrink-0 text-right font-mono text-xs text-slate-400">
                    {row.row}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium text-slate-900">
                      {row.name || '—'}
                    </span>
                    <span className="block truncate font-mono text-xs text-slate-500">
                      {row.e164 ? formatPhone(row.e164) : `${row.phone} (not dialable)`}
                    </span>
                    {row.status && (
                      <span className="mt-0.5 block truncate text-xs text-slate-500">
                        {row.status.split(',')[0]}
                      </span>
                    )}
                  </span>
                  {row.e164 ? (
                    <Link
                      to={`/magenta/dial?to=${encodeURIComponent(row.e164)}`}
                      className="shrink-0 rounded border border-emerald-600 px-3 py-1.5 text-sm font-semibold text-emerald-800 hover:bg-emerald-50"
                    >
                      Dial
                    </Link>
                  ) : (
                    <span className="shrink-0 text-xs text-slate-400">no number</span>
                  )}
                </li>
              ))}
            </ul>
          )}
          {list.data && rows.length === 0 && (
            <p className="mt-3 text-sm text-slate-600">No contact matches “{search}”.</p>
          )}
        </div>
      )}
    </section>
  );
}
