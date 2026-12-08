import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';

import { formatSwNumber, SwButton, SwCard, SwError, SwPageHeader } from '../components/sw-ui';
import { refreshSwBootstrap } from '../hooks/use-sw-phone';
import { signalwireErrorText, swApi } from '../lib/sw-api';

/**
 * Owner tools. Nothing here creates, buys or changes anything at SignalWire: the account
 * check is read-only, and a caller ID can only be registered after SignalWire already
 * lists it as a purchased number or verified caller ID in this space.
 */
export function SwAdminPage() {
  const queryClient = useQueryClient();
  // Each click is a new key, so every "Re-check" really asks SignalWire again (bypassing the 5-minute cache).
  const [recheck, setRecheck] = useState(0);
  const readiness = useQuery({
    queryKey: ['signalwire', 'admin', 'readiness', recheck],
    queryFn: () => swApi.admin.accountReadiness(recheck > 0),
    retry: 0,
  });
  const callerIds = useQuery({
    queryKey: ['signalwire', 'admin', 'caller-ids'],
    queryFn: swApi.admin.callerIds,
  });
  const suppressions = useQuery({
    queryKey: ['signalwire', 'admin', 'suppressions'],
    queryFn: swApi.admin.suppressions,
  });
  const access = useQuery({
    queryKey: ['signalwire', 'admin', 'access'],
    queryFn: swApi.admin.access,
  });
  const [callerForm, setCallerForm] = useState({
    e164: '',
    label: '',
    gatewayName: '',
    userId: '',
  });
  const [suppressForm, setSuppressForm] = useState({ number: '', reason: '' });
  const [accessForm, setAccessForm] = useState({ userId: '', note: '' });
  const refreshAll = () => {
    void queryClient.invalidateQueries({ queryKey: ['signalwire', 'admin'] });
    void refreshSwBootstrap();
  };

  const createCaller = useMutation({
    mutationFn: () =>
      swApi.admin.createCallerId({
        e164: callerForm.e164.trim(),
        label: callerForm.label || undefined,
        gatewayName: callerForm.gatewayName || undefined,
        userId: callerForm.userId || undefined,
      }),
    onSuccess: () => {
      setCallerForm({ e164: '', label: '', gatewayName: '', userId: '' });
      refreshAll();
    },
  });
  const updateCaller = useMutation({
    mutationFn: (input: { id: string; active?: boolean; gatewayName?: string }) =>
      swApi.admin.updateCallerId(input.id, input),
    onSuccess: refreshAll,
  });
  const reverify = useMutation({ mutationFn: swApi.admin.reverifyCallerId, onSuccess: refreshAll });
  const suppress = useMutation({
    mutationFn: () => swApi.admin.suppress(suppressForm.number, suppressForm.reason),
    onSuccess: () => {
      setSuppressForm({ number: '', reason: '' });
      refreshAll();
    },
  });
  const unsuppress = useMutation({ mutationFn: swApi.admin.unsuppress, onSuccess: refreshAll });
  const setAccess = useMutation({
    mutationFn: (input: { userId: string; enabled: boolean; note?: string }) =>
      swApi.admin.setAccess(input.userId, input.enabled, input.note),
    onSuccess: () => {
      setAccessForm({ userId: '', note: '' });
      refreshAll();
    },
  });

  return (
    <div className="space-y-4">
      <SwPageHeader title="Owner">
        Account readiness, caller IDs, the do-not-call list and who may use this line.
      </SwPageHeader>

      <SwCard
        title="SignalWire account (read-only check)"
        actions={
          <SwButton onClick={() => setRecheck((n) => n + 1)} disabled={readiness.isFetching}>
            {readiness.isFetching ? 'Checking…' : 'Re-check'}
          </SwButton>
        }
      >
        {readiness.isError && <SwError>{signalwireErrorText(readiness.error)}</SwError>}
        {readiness.data && (
          <dl className="grid gap-x-6 gap-y-1 text-sm sm:grid-cols-[12rem_1fr]">
            <dt className="text-slate-500">Reachable</dt>
            <dd>
              {readiness.data.reachable
                ? 'Yes'
                : `No${readiness.data.error ? ` — ${readiness.data.error}` : ''}`}
            </dd>
            <dt className="text-slate-500">Account</dt>
            <dd>
              {readiness.data.account
                ? `${readiness.data.account.status ?? '?'} (${readiness.data.account.type ?? '?'})`
                : '—'}
            </dd>
            <dt className="text-slate-500">SIP domain</dt>
            <dd>{readiness.data.sipDomain ?? '—'}</dd>
            <dt className="text-slate-500">Default codecs / encryption</dt>
            <dd>
              {readiness.data.defaultCodecs.join(', ') || '—'} /{' '}
              {readiness.data.defaultEncryption ?? '—'}
            </dd>
            <dt className="text-slate-500">SIP credentials</dt>
            <dd>{readiness.data.sipCredentialCount ?? 'unreadable'}</dd>
            <dt className="text-slate-500">Phone numbers</dt>
            <dd>{readiness.data.phoneNumberCount ?? 'unreadable'}</dd>
            <dt className="text-slate-500">Verified caller IDs</dt>
            <dd>
              {readiness.data.verifiedCallerIds
                .map((v) => `${v.maskedNumber}${v.verified ? '' : ' (unverified)'}`)
                .join(', ') || 'none'}
            </dd>
            <dt className="text-slate-500">Balance</dt>
            <dd>Not readable with a project token</dd>
          </dl>
        )}
        {readiness.data && (
          <ul className="mt-2 list-disc pl-5 text-xs text-slate-500">
            {readiness.data.notes.map((n) => (
              <li key={n}>{n}</li>
            ))}
          </ul>
        )}
      </SwCard>

      <SwCard title="Caller IDs">
        <p className="mb-2 text-xs text-slate-600">
          SignalWire sets the caller ID from the SIP credential’s “send as” number, so each caller
          ID needs its own gateway (named <span className="font-mono">sw_…</span>) on the SignalWire
          call server, configured by hand on that host.
        </p>
        <ul className="divide-y divide-slate-100 text-sm">
          {callerIds.data?.map((c) => (
            <li key={c.id} className="flex flex-wrap items-center gap-2 py-2">
              <span className="font-medium">{formatSwNumber(c.e164)}</span>
              <span className="text-xs text-slate-500">
                {c.kind} · {c.gatewayConfigured ? 'gateway set' : 'no gateway'} ·{' '}
                {c.verifiedAt
                  ? `confirmed ${new Date(c.verifiedAt).toLocaleDateString()}`
                  : 'not confirmed'}{' '}
                · {c.active ? 'active' : 'inactive'}
              </span>
              <span className="ml-auto flex gap-2">
                <SwButton onClick={() => reverify.mutate(c.id)}>Re-confirm</SwButton>
                <SwButton onClick={() => updateCaller.mutate({ id: c.id, active: !c.active })}>
                  {c.active ? 'Deactivate' : 'Activate'}
                </SwButton>
              </span>
            </li>
          ))}
        </ul>
        <form
          className="mt-3 grid gap-2 sm:grid-cols-5"
          onSubmit={(e) => {
            e.preventDefault();
            createCaller.mutate();
          }}
        >
          <input
            placeholder="E.164, e.g. +1NXXNXXXXXX"
            aria-label="Caller ID number"
            value={callerForm.e164}
            onChange={(e) => setCallerForm({ ...callerForm, e164: e.target.value })}
            className="rounded-md border-slate-300 text-sm"
          />
          <input
            placeholder="Label"
            aria-label="Label"
            value={callerForm.label}
            onChange={(e) => setCallerForm({ ...callerForm, label: e.target.value })}
            className="rounded-md border-slate-300 text-sm"
          />
          <input
            placeholder="Gateway (sw_…)"
            aria-label="Gateway name"
            value={callerForm.gatewayName}
            onChange={(e) => setCallerForm({ ...callerForm, gatewayName: e.target.value })}
            className="rounded-md border-slate-300 text-sm"
          />
          <input
            placeholder="User id (default: you)"
            aria-label="Assign to user id"
            value={callerForm.userId}
            onChange={(e) => setCallerForm({ ...callerForm, userId: e.target.value })}
            className="rounded-md border-slate-300 text-sm"
          />
          <SwButton
            type="submit"
            tone="primary"
            disabled={!callerForm.e164 || createCaller.isPending}
          >
            Register
          </SwButton>
        </form>
        {(createCaller.isError || updateCaller.isError || reverify.isError) && (
          <div className="mt-2">
            <SwError>
              {signalwireErrorText(createCaller.error ?? updateCaller.error ?? reverify.error)}
            </SwError>
          </div>
        )}
      </SwCard>

      <SwCard title="Do-not-call list (SignalWire)">
        <p className="mb-2 text-xs text-slate-600">
          Calls to these numbers are refused. The console’s shared do-not-call list is also honored
          (read-only).
        </p>
        <form
          className="flex flex-wrap gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            suppress.mutate();
          }}
        >
          <input
            placeholder="Number"
            aria-label="Number to suppress"
            value={suppressForm.number}
            onChange={(e) => setSuppressForm({ ...suppressForm, number: e.target.value })}
            className="rounded-md border-slate-300 text-sm"
          />
          <input
            placeholder="Reason"
            aria-label="Reason"
            value={suppressForm.reason}
            onChange={(e) => setSuppressForm({ ...suppressForm, reason: e.target.value })}
            className="rounded-md border-slate-300 text-sm"
          />
          <SwButton type="submit" disabled={!suppressForm.number || suppressForm.reason.length < 2}>
            Add
          </SwButton>
        </form>
        {suppress.isError && (
          <div className="mt-2">
            <SwError>{signalwireErrorText(suppress.error)}</SwError>
          </div>
        )}
        <ul className="mt-2 divide-y divide-slate-100 text-sm">
          {suppressions.data?.map((s) => (
            <li key={s.e164} className="flex items-center py-2">
              {formatSwNumber(s.e164)}{' '}
              <span className="ml-2 text-xs text-slate-500">{s.reason}</span>
              <span className="ml-auto">
                <SwButton onClick={() => unsuppress.mutate(s.e164)}>Remove</SwButton>
              </span>
            </li>
          ))}
        </ul>
      </SwCard>

      <SwCard title="Access">
        <p className="mb-2 text-xs text-slate-600">
          The owner always has access. Other accounts need a grant here; revoking also revokes their
          SIP credentials.
        </p>
        <ul className="divide-y divide-slate-100 text-sm">
          {access.data?.map((a) => (
            <li key={a.userId} className="flex items-center gap-2 py-2">
              <span>{a.email ?? a.userId}</span>
              <span className="text-xs text-slate-500">{a.enabled ? 'enabled' : 'revoked'}</span>
              <span className="ml-auto">
                <SwButton
                  onClick={() => setAccess.mutate({ userId: a.userId, enabled: !a.enabled })}
                >
                  {a.enabled ? 'Revoke' : 'Enable'}
                </SwButton>
              </span>
            </li>
          ))}
        </ul>
        <form
          className="mt-2 flex flex-wrap gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            setAccess.mutate({
              userId: accessForm.userId.trim(),
              enabled: true,
              note: accessForm.note || undefined,
            });
          }}
        >
          <input
            placeholder="User id"
            aria-label="User id to grant"
            value={accessForm.userId}
            onChange={(e) => setAccessForm({ ...accessForm, userId: e.target.value })}
            className="rounded-md border-slate-300 text-sm"
          />
          <input
            placeholder="Note"
            aria-label="Note"
            value={accessForm.note}
            onChange={(e) => setAccessForm({ ...accessForm, note: e.target.value })}
            className="rounded-md border-slate-300 text-sm"
          />
          <SwButton type="submit" disabled={!accessForm.userId.trim()}>
            Grant
          </SwButton>
        </form>
        {setAccess.isError && (
          <div className="mt-2">
            <SwError>{signalwireErrorText(setAccess.error)}</SwError>
          </div>
        )}
      </SwCard>
    </div>
  );
}
