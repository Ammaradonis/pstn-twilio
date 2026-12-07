import type { ContactDto } from '@pstn-twilio/shared';
import { useMemo, useState } from 'react';

import { formatPhone } from '../../lib/format';

export interface ContactPickerProps {
  contacts: ContactDto[];
  loading: boolean;
  error: string | null;
  disabled: boolean;
  /** Puts the number into the dial field. Never places the call. */
  onUseNumber: (e164: string) => void;
}

const MAX_RESULTS = 8;

/**
 * Finds a saved contact and puts one of its numbers into the dial field. The
 * contacts are the account's own (from the voice app); none are invented here.
 */
export function ContactPicker({
  contacts,
  loading,
  error,
  disabled,
  onUseNumber,
}: ContactPickerProps) {
  const [query, setQuery] = useState('');

  const matches = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const digits = needle.replace(/\D/g, '');
    const withPhones = contacts.filter((contact) => contact.phones.length > 0);
    const filtered = needle
      ? withPhones.filter(
          (contact) =>
            contact.name.toLowerCase().includes(needle) ||
            (contact.company ?? '').toLowerCase().includes(needle) ||
            (digits.length >= 3 && contact.phones.some((phone) => phone.e164.includes(digits))),
        )
      : withPhones.filter((contact) => contact.starred);
    return filtered.slice(0, MAX_RESULTS);
  }, [contacts, query]);

  return (
    <section
      aria-labelledby="contacts-title"
      className="rounded-xl border border-slate-200 bg-white shadow-sm"
    >
      <header className="border-b border-slate-100 px-4 py-3">
        <h2 id="contacts-title" className="text-sm font-semibold text-slate-900">
          Contacts
        </h2>
      </header>
      <div className="px-4 py-3">
        <label htmlFor="contact-search" className="sr-only">
          Search contacts
        </label>
        <input
          id="contact-search"
          type="search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="Search by name, company or number"
          autoComplete="off"
          className="w-full rounded-lg border-slate-300 text-sm shadow-sm focus:border-slate-900 focus:ring-slate-900"
        />
        {loading ? (
          <p className="mt-3 text-sm text-slate-500">Loading contacts…</p>
        ) : error ? (
          <p role="alert" className="mt-3 text-sm text-rose-800">
            {error}
          </p>
        ) : matches.length === 0 ? (
          <p className="mt-3 text-sm text-slate-500">
            {query.trim()
              ? 'No contact matches.'
              : contacts.length === 0
                ? 'No contacts saved on this account.'
                : 'Type to search your contacts.'}
          </p>
        ) : (
          <ul className="mt-2 divide-y divide-slate-100">
            {matches.map((contact) =>
              contact.phones.map((phone) => (
                <li key={`${contact.id}-${phone.e164}`} className="flex items-center gap-3 py-2">
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium text-slate-900">{contact.name}</p>
                    <p className="truncate text-xs text-slate-500">
                      {phone.label ? `${phone.label} · ` : ''}
                      <span className="font-mono">{formatPhone(phone.e164)}</span>
                    </p>
                  </div>
                  <button
                    type="button"
                    disabled={disabled}
                    onClick={() => onUseNumber(phone.e164)}
                    aria-label={`Use ${contact.name}, ${formatPhone(phone.e164)}`}
                    className="shrink-0 rounded-md border border-slate-300 px-2.5 py-1 text-xs font-semibold text-slate-700 hover:bg-slate-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-slate-900 disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    Use
                  </button>
                </li>
              )),
            )}
          </ul>
        )}
      </div>
    </section>
  );
}
