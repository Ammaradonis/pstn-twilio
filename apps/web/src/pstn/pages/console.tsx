import { normalizePstnDestination, type PstnProvider } from '@pstn-twilio/shared';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';

import {
  PstnBadge,
  PstnButton,
  PstnCard,
  PstnEmpty,
  PstnError,
  PstnPageHeader,
  PstnNotice,
  formatE164,
  formatWhen,
  providerLabel,
} from '../components/pstn-ui';
import type { PstnDeviceSnapshot } from '../hooks/use-pstn-device';
import { pstnApi } from '../lib/pstn-api';

/**
 * The dialer.
 *
 * The browser verifies the number and shows the reason when it refuses, using the
 * same policy module the API enforces — one implementation, so the two cannot
 * disagree. It never chooses the caller ID: the selected number's own E.164 is the
 * only caller ID the server will present.
 */

const KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '*', '0', '#'];

export function PstnDialPage({
  provider,
  device,
}: {
  provider: PstnProvider;
  device: PstnDeviceSnapshot & {
    dial: (input: { numberId: string; destination: string; recordCall?: boolean }) => void;
  };
}) {
  const api = useMemo(() => pstnApi(provider), [provider]);
  const [params] = useSearchParams();
  const [destination, setDestination] = useState('');
  const [selectedNumberId, setSelectedNumberId] = useState<string | null>(params.get('number'));

  const numbers = useQuery({
    queryKey: ['pstn', provider, 'numbers'],
    queryFn: () => api.numbers(),
  });

  const voiceNumbers = (numbers.data ?? []).filter(
    (number) => number.voice && number.active && number.outboundEnabled,
  );
  const effectiveNumber =
    voiceNumbers.find((number) => number.id === selectedNumberId) ?? voiceNumbers[0] ?? null;

  const check = destination.trim() ? normalizePstnDestination(destination) : null;
  const registered = device.linkState === 'registered';
  const canDial = Boolean(check?.allowed && effectiveNumber && registered);

  return (
    <section className="space-y-4">
      <PstnPageHeader
        title="Dial"
        provider={provider}
        subtitle={
          registered
            ? 'Registered — calls go out through this carrier only.'
            : 'Not registered — dialling is disabled until the SIP stack registers.'
        }
      />

      {numbers.isError ? <PstnError>Could not load the numbers for this account.</PstnError> : null}

      {numbers.data && voiceNumbers.length === 0 ? (
        <PstnEmpty>
          No voice-capable {providerLabel(provider)} number is available, so there is no caller ID
          to present. Add a number at the carrier and sync it from the Numbers page.
        </PstnEmpty>
      ) : null}

      <PstnCard title="Call from">
        {voiceNumbers.length === 0 ? (
          <p className="text-sm text-slate-600">Nothing available.</p>
        ) : (
          <select
            className="w-full max-w-sm rounded border border-slate-300 px-2 py-1.5 text-sm"
            value={effectiveNumber?.id ?? ''}
            onChange={(event) => setSelectedNumberId(event.target.value)}
            aria-label="Caller ID"
          >
            {voiceNumbers.map((number) => (
              <option key={number.id} value={number.id}>
                {formatE164(number.e164)}
                {number.sms ? ' · sms' : ''}
              </option>
            ))}
          </select>
        )}
        <p className="mt-2 text-xs text-slate-500">
          The caller ID is the selected number&apos;s own E.164. It is chosen on the server and
          cannot be overridden by the browser.
        </p>
      </PstnCard>

      <PstnCard title="Destination">
        <div className="flex flex-wrap items-center gap-2">
          <input
            value={destination}
            onChange={(event) => setDestination(event.target.value)}
            inputMode="tel"
            placeholder="+1 555 010 2030"
            className="min-w-0 flex-1 rounded border border-slate-300 px-2 py-1.5 font-mono text-sm focus:border-slate-500 focus:outline-none"
            aria-label="Destination number"
          />
          <PstnButton onClick={() => setDestination('')}>Clear</PstnButton>
        </div>

        {check && !check.allowed ? (
          <p role="alert" className="mt-2 text-sm text-rose-700">
            {check.message}
          </p>
        ) : null}
        {check?.allowed ? (
          <p role="status" className="mt-2 text-sm text-emerald-700">
            Will dial {formatE164(check.normalized)} ({check.destinationClass}).
          </p>
        ) : null}

        <div className="mt-3 grid max-w-xs grid-cols-3 gap-1">
          {KEYS.map((key) => (
            <button
              key={key}
              type="button"
              onClick={() => setDestination((current) => `${current}${key}`)}
              className="rounded border border-slate-200 px-3 py-2 text-base hover:bg-slate-50"
            >
              {key}
            </button>
          ))}
        </div>

        <div className="mt-3 flex flex-wrap items-center gap-2">
          <PstnButton
            tone="success"
            disabled={!canDial}
            onClick={() => {
              if (!effectiveNumber || !check?.normalized) return;
              device.dial({
                numberId: effectiveNumber.id,
                destination: check.normalized,
              });
            }}
          >
            Call
          </PstnButton>
          {!registered ? (
            <span className="text-xs text-amber-700">
              Waiting for SIP registration before a call can be placed.
            </span>
          ) : null}
        </div>
      </PstnCard>

      <PstnNotice>
        Emergency calling is not available on this softphone, and premium-rate numbers are blocked
        before the call is placed. Use a mobile or landline phone for emergency calls.
      </PstnNotice>
    </section>
  );
}

export function PstnCallsPage({ provider }: { provider: PstnProvider }) {
  const api = useMemo(() => pstnApi(provider), [provider]);
  const [direction, setDirection] = useState<'ALL' | 'INBOUND' | 'OUTBOUND'>('ALL');

  const calls = useQuery({
    queryKey: ['pstn', provider, 'calls', direction],
    queryFn: () => api.calls({ limit: 50, direction: direction === 'ALL' ? undefined : direction }),
  });

  return (
    <section className="space-y-4">
      <PstnPageHeader
        title="Call history"
        provider={provider}
        actions={
          <select
            value={direction}
            onChange={(event) => setDirection(event.target.value as typeof direction)}
            className="rounded border border-slate-300 px-2 py-1.5 text-sm"
            aria-label="Filter by direction"
          >
            <option value="ALL">All</option>
            <option value="INBOUND">Inbound</option>
            <option value="OUTBOUND">Outbound</option>
          </select>
        }
      />

      {calls.isError ? <PstnError>Could not load call history.</PstnError> : null}
      {calls.data && calls.data.items.length === 0 ? (
        <PstnEmpty>No calls recorded yet.</PstnEmpty>
      ) : null}

      {calls.data && calls.data.items.length > 0 ? (
        <div className="overflow-x-auto rounded border border-slate-200 bg-white">
          <table className="min-w-full text-sm">
            <thead className="bg-slate-50 text-left text-xs uppercase tracking-wide text-slate-500">
              <tr>
                <th className="px-3 py-2">When</th>
                <th className="px-3 py-2">Direction</th>
                <th className="px-3 py-2">Number</th>
                <th className="px-3 py-2">Status</th>
                <th className="px-3 py-2">Duration</th>
                <th className="px-3 py-2">Recording</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {calls.data.items.map((call) => (
                <tr key={call.id} className="align-top">
                  <td className="whitespace-nowrap px-3 py-2 text-slate-700">
                    {formatWhen(call.startedAt ?? null)}
                  </td>
                  <td className="px-3 py-2">
                    <PstnBadge tone={call.direction === 'INBOUND' ? 'neutral' : 'ok'}>
                      {call.direction.toLowerCase()}
                    </PstnBadge>
                  </td>
                  <td className="px-3 py-2 font-mono">
                    {formatE164(call.direction === 'INBOUND' ? call.fromE164 : call.toE164)}
                  </td>
                  <td className="px-3 py-2">
                    <span className="text-slate-800">{call.status.toLowerCase()}</span>
                    {call.errorDetail ? (
                      <span className="block text-xs text-rose-700">{call.errorDetail}</span>
                    ) : null}
                  </td>
                  <td className="px-3 py-2 text-slate-700">{call.durationSeconds ?? '—'}</td>
                  <td className="px-3 py-2">
                    {call.recordingReady ? (
                      <PstnBadge tone="ok">ready</PstnBadge>
                    ) : call.hasRecording ? (
                      <PstnBadge tone="warn">processing</PstnBadge>
                    ) : (
                      <span className="text-xs text-slate-500">—</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
    </section>
  );
}

export function PstnMessagesPage({ provider }: { provider: PstnProvider }) {
  const api = useMemo(() => pstnApi(provider), [provider]);
  const [openKey, setOpenKey] = useState<string | null>(null);
  const [body, setBody] = useState('');

  const conversations = useQuery({
    queryKey: ['pstn', provider, 'conversations'],
    queryFn: () => api.conversations(),
    refetchInterval: 30_000,
  });

  const thread = useQuery({
    queryKey: ['pstn', provider, 'thread', openKey],
    queryFn: () => api.thread(openKey!),
    enabled: Boolean(openKey),
  });

  const send = useMutation({
    mutationFn: (input: { phoneNumberId: string; toNumber: string; body: string }) =>
      api.sendMessage(input),
    onSuccess: () => {
      setBody('');
      void thread.refetch();
      void conversations.refetch();
    },
  });

  const active = conversations.data?.find((entry) => entry.conversationKey === openKey) ?? null;

  return (
    <section className="space-y-4">
      <PstnPageHeader
        title="Messages"
        provider={provider}
        subtitle="SMS only where the carrier reports it as provisioned on the number."
      />

      {conversations.isError ? <PstnError>Could not load conversations.</PstnError> : null}
      {conversations.data && conversations.data.length === 0 ? (
        <PstnEmpty>
          No messages yet. A number must report SMS capability before one can be sent.
        </PstnEmpty>
      ) : null}

      {conversations.data && conversations.data.length > 0 ? (
        <div className="grid gap-4 md:grid-cols-[18rem_1fr]">
          <ul className="divide-y divide-slate-100 rounded border border-slate-200 bg-white">
            {conversations.data.map((conversation) => (
              <li key={conversation.conversationKey}>
                <button
                  type="button"
                  onClick={() => {
                    setOpenKey(conversation.conversationKey);
                    void api.markRead(conversation.conversationKey).then(() => {
                      void conversations.refetch();
                    });
                  }}
                  className={`flex w-full items-center gap-2 px-3 py-2 text-left text-sm hover:bg-slate-50 ${
                    conversation.conversationKey === openKey ? 'bg-slate-100' : ''
                  }`}
                >
                  <span className="font-mono">{formatE164(conversation.peerE164)}</span>
                  {conversation.unread > 0 ? (
                    <PstnBadge tone="ok">{conversation.unread}</PstnBadge>
                  ) : null}
                  <span className="ml-auto text-xs text-slate-500">
                    {conversation.messageCount}
                  </span>
                </button>
              </li>
            ))}
          </ul>

          <div className="rounded border border-slate-200 bg-white p-3">
            {!active ? (
              <PstnEmpty>Select a conversation.</PstnEmpty>
            ) : (
              <>
                <ul className="max-h-80 space-y-2 overflow-y-auto">
                  {(thread.data ?? []).map((message) => (
                    <li
                      key={message.id}
                      className={`max-w-[85%] rounded px-2 py-1.5 text-sm ${
                        message.direction === 'OUTBOUND'
                          ? 'ml-auto bg-slate-900 text-white'
                          : 'bg-slate-100 text-slate-900'
                      }`}
                    >
                      <p className="whitespace-pre-wrap">{message.body}</p>
                      <p className="mt-0.5 text-[11px] opacity-70">
                        {formatWhen(message.createdAt)} · {message.status.toLowerCase()}
                      </p>
                      {message.errorDetail ? (
                        <p className="text-[11px] text-rose-700">{message.errorDetail}</p>
                      ) : null}
                    </li>
                  ))}
                </ul>

                <div className="mt-3 flex items-center gap-2">
                  <input
                    value={body}
                    onChange={(event) => setBody(event.target.value)}
                    className="min-w-0 flex-1 rounded border border-slate-300 px-2 py-1.5 text-sm"
                    placeholder="Message"
                    aria-label="Message body"
                  />
                  <PstnButton
                    tone="primary"
                    disabled={!body.trim() || !active.numberId || send.isPending}
                    onClick={() => {
                      if (!active.numberId) return;
                      send.mutate({
                        phoneNumberId: active.numberId,
                        toNumber: active.peerE164,
                        body,
                      });
                    }}
                  >
                    Send
                  </PstnButton>
                </div>
                {send.isError ? (
                  <p role="alert" className="mt-2 text-sm text-rose-700">
                    {send.error instanceof Error ? send.error.message : 'The message was not sent.'}
                  </p>
                ) : null}
              </>
            )}
          </div>
        </div>
      ) : null}
    </section>
  );
}

export function PstnSettingsPage({ provider }: { provider: PstnProvider }) {
  const api = useMemo(() => pstnApi(provider), [provider]);
  const recordings = useQuery({
    queryKey: ['pstn', provider, 'recordings'],
    queryFn: () => api.recordings(),
  });

  return (
    <section className="space-y-4">
      <PstnPageHeader title="Settings" provider={provider} />

      <PstnCard title="This portal only controls its own carrier">
        <ul className="list-disc space-y-1 pl-5 text-sm text-slate-700">
          <li>
            Numbers, calls, messages and recordings on this page belong to {providerLabel(provider)}
            . Nothing here can see or affect another carrier.
          </li>
          <li>
            The caller ID is always the selected number&apos;s own E.164, decided on the server.
          </li>
          <li>
            Emergency calling is not offered, and premium-rate destinations are refused before the
            call reaches the carrier.
          </li>
          <li>
            Recording is off unless it is enabled for the account and the number. A recording is
            stored in object storage and played back through an authenticated request.
          </li>
        </ul>
      </PstnCard>

      <PstnCard title="Recordings">
        {recordings.isError ? <PstnError>Could not load recordings.</PstnError> : null}
        {recordings.data && recordings.data.length === 0 ? (
          <PstnEmpty>
            No recordings. FreeSWITCH records the bridged audio only when recording is enabled for
            the call.
          </PstnEmpty>
        ) : null}
        {recordings.data && recordings.data.length > 0 ? (
          <ul className="divide-y divide-slate-100 text-sm">
            {recordings.data.map((recording) => (
              <li key={recording.id} className="flex flex-wrap items-center gap-2 py-2">
                <PstnBadge tone={recording.ready ? 'ok' : 'warn'}>
                  {recording.ready ? 'ready' : recording.status.toLowerCase()}
                </PstnBadge>
                <span className="font-mono text-xs">{recording.callId ?? 'unlinked'}</span>
                <span className="text-xs text-slate-500">
                  {recording.durationSeconds ? `${recording.durationSeconds}s` : '—'} ·{' '}
                  {formatWhen(recording.startedAt)}
                </span>
                {recording.ready ? (
                  <PstnButton
                    className="ml-auto text-xs"
                    onClick={() => {
                      // An <a href> cannot carry the bearer token, so the media is
                      // fetched through the authenticated client and handed to the
                      // browser as an object URL.
                      void api
                        .recordingMedia(recording.id)
                        .then((blob) => {
                          const url = URL.createObjectURL(blob);
                          const anchor = document.createElement('a');
                          anchor.href = url;
                          anchor.download = `recording-${recording.id}.wav`;
                          anchor.click();
                          window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
                        })
                        .catch(() => undefined);
                    }}
                  >
                    Download
                  </PstnButton>
                ) : null}
              </li>
            ))}
          </ul>
        ) : null}
        <p className="mt-2 text-xs text-slate-500">
          Playback requires a signed-in session; the link above is the authenticated endpoint, not a
          public URL.
        </p>
      </PstnCard>
    </section>
  );
}
