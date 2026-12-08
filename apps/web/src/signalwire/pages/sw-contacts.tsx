import type { SignalwireContactDto } from '@pstn-twilio/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Link } from 'react-router-dom';

import {
  formatSwNumber,
  SwButton,
  SwCard,
  SwEmpty,
  SwError,
  SwPageHeader,
} from '../components/sw-ui';
import { signalwireErrorText, swApi } from '../lib/sw-api';

/** SignalWire contacts: separate from the console's Twilio contacts and the voice app's. */
export function SwContactsPage() {
  const queryClient = useQueryClient();
  const [q, setQ] = useState('');
  const [editing, setEditing] = useState<SignalwireContactDto | null>(null);
  const [form, setForm] = useState({ name: '', number: '', notes: '' });
  const contacts = useQuery({
    queryKey: ['signalwire', 'contacts', q],
    queryFn: () => swApi.contacts(q || undefined),
  });
  const invalidate = () => queryClient.invalidateQueries({ queryKey: ['signalwire', 'contacts'] });
  const save = useMutation({
    mutationFn: () =>
      editing
        ? swApi.updateContact(editing.id, form)
        : swApi.createContact({ ...form, notes: form.notes || undefined }),
    onSuccess: () => {
      setEditing(null);
      setForm({ name: '', number: '', notes: '' });
      void invalidate();
    },
  });
  const remove = useMutation({
    mutationFn: (id: string) => swApi.deleteContact(id),
    onSuccess: () => void invalidate(),
  });

  return (
    <div className="space-y-4">
      <SwPageHeader title="Contacts">People you call on the SignalWire line.</SwPageHeader>
      <SwCard title={editing ? `Edit ${editing.name}` : 'Add a contact'}>
        <form
          className="grid gap-2 sm:grid-cols-[1fr_1fr_1fr_auto]"
          onSubmit={(event) => {
            event.preventDefault();
            if (form.name.trim() && form.number.trim()) save.mutate();
          }}
        >
          <input
            aria-label="Name"
            placeholder="Name"
            value={form.name}
            maxLength={80}
            onChange={(e) => setForm({ ...form, name: e.target.value })}
            className="rounded-md border-slate-300 text-sm"
          />
          <input
            aria-label="Number"
            placeholder="Number"
            inputMode="tel"
            value={form.number}
            maxLength={40}
            onChange={(e) => setForm({ ...form, number: e.target.value })}
            className="rounded-md border-slate-300 text-sm"
          />
          <input
            aria-label="Notes"
            placeholder="Notes (optional)"
            value={form.notes}
            maxLength={500}
            onChange={(e) => setForm({ ...form, notes: e.target.value })}
            className="rounded-md border-slate-300 text-sm"
          />
          <div className="flex gap-2">
            <SwButton
              type="submit"
              tone="primary"
              disabled={save.isPending || !form.name.trim() || !form.number.trim()}
            >
              {editing ? 'Save' : 'Add'}
            </SwButton>
            {editing && (
              <SwButton
                onClick={() => {
                  setEditing(null);
                  setForm({ name: '', number: '', notes: '' });
                }}
              >
                Cancel
              </SwButton>
            )}
          </div>
        </form>
        {save.isError && (
          <div className="mt-2">
            <SwError>{signalwireErrorText(save.error)}</SwError>
          </div>
        )}
      </SwCard>
      <input
        type="search"
        value={q}
        onChange={(e) => setQ(e.target.value.slice(0, 60))}
        placeholder="Search"
        aria-label="Search contacts"
        className="w-full max-w-xs rounded-md border-slate-300 text-sm"
      />
      {contacts.isLoading && <p className="text-sm text-slate-500">Loading…</p>}
      {contacts.isError && (
        <SwError>Could not load contacts: {signalwireErrorText(contacts.error)}</SwError>
      )}
      {contacts.data?.length === 0 && <SwEmpty>No contacts yet.</SwEmpty>}
      {contacts.data && contacts.data.length > 0 && (
        <ul className="divide-y divide-slate-100 rounded-xl border border-slate-200 bg-white shadow-sm">
          {contacts.data.map((contact) => (
            <li key={contact.id} className="flex flex-wrap items-center gap-3 px-4 py-3">
              <div className="min-w-0">
                <p className="text-sm font-medium text-slate-900">{contact.name}</p>
                <p className="text-xs text-slate-600">
                  {formatSwNumber(contact.e164)}
                  {contact.notes ? ` · ${contact.notes}` : ''}
                </p>
              </div>
              <div className="ml-auto flex gap-2">
                <Link
                  to={`/signalwire/dial?number=${encodeURIComponent(contact.e164)}`}
                  className="rounded-md bg-emerald-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-emerald-700"
                >
                  Dial
                </Link>
                <SwButton
                  onClick={() => {
                    setEditing(contact);
                    setForm({
                      name: contact.name,
                      number: contact.e164,
                      notes: contact.notes ?? '',
                    });
                  }}
                >
                  Edit
                </SwButton>
                <SwButton
                  onClick={() =>
                    window.confirm(`Delete ${contact.name}?`) && remove.mutate(contact.id)
                  }
                >
                  Delete
                </SwButton>
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
