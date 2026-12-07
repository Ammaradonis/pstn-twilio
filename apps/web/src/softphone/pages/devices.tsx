import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';

import { LinkStatusPill, linkHelp } from '../components/link-status';
import { deviceLabel, resolveDeviceId, useSoftphoneDevice } from '../hooks/use-softphone-device';
import { softphoneApi } from '../lib/softphone-api';

/**
 * Devices and audio settings.
 *
 * The device list is where a credential can be revoked, so it shows the credential's
 * expiry — an operator needs to be able to answer "is this phone still authorised?"
 * without reading a database.
 */
export function DevicesPage() {
  const device = useSoftphoneDevice();
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState<string | null>(null);

  const devices = useQuery({
    queryKey: ['softphone', 'devices'],
    queryFn: () => softphoneApi.devices(),
  });

  async function revoke(id: string) {
    setBusy(id);
    try {
      await softphoneApi.revokeDevice(id);
      await queryClient.invalidateQueries({ queryKey: ['softphone', 'devices'] });
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="space-y-6">
      <header>
        <h1 className="text-xl font-semibold text-slate-900">Device and audio</h1>
        <p className="mt-1 text-sm text-slate-600">
          Each browser gets its own short-lived SIP credential. Revoking one device does not affect
          the others.
        </p>
      </header>

      <section className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-semibold text-slate-900">This device</h2>
          <LinkStatusPill state={device.linkState} />
        </div>
        <p className="mt-1 text-xs text-slate-500">
          {device.linkDetail ?? linkHelp(device.linkState)}
        </p>

        <dl className="mt-3 grid gap-2 text-sm sm:grid-cols-2">
          <div>
            <dt className="text-slate-500">Device id</dt>
            <dd className="font-mono text-xs text-slate-800">
              {device.deviceId ?? resolveDeviceId()}
            </dd>
          </div>
          <div>
            <dt className="text-slate-500">Label</dt>
            <dd className="text-slate-800">{deviceLabel().name}</dd>
          </div>
          <div>
            <dt className="text-slate-500">SIP user</dt>
            <dd className="font-mono text-xs text-slate-800">{device.sipUsername ?? '—'}</dd>
          </div>
          <div>
            <dt className="text-slate-500">Credential expires</dt>
            <dd className="text-slate-800">
              {device.credentialExpiresAt
                ? new Date(device.credentialExpiresAt).toLocaleString()
                : '—'}
            </dd>
          </div>
          <div>
            <dt className="text-slate-500">Microphone permission</dt>
            <dd className="text-slate-800">{device.micPermission}</dd>
          </div>
        </dl>

        {device.micError && (
          <p className="mt-3 rounded-md bg-rose-50 px-3 py-2 text-sm text-rose-800">
            {device.micError}
          </p>
        )}

        <div className="mt-4 flex flex-wrap gap-2">
          <button
            type="button"
            onClick={() => void device.reconnect()}
            className="rounded-lg border border-slate-300 px-4 py-2 text-sm font-semibold text-slate-800 hover:bg-slate-50"
          >
            Reconnect and rotate credential
          </button>
          <button
            type="button"
            onClick={() => device.teardown()}
            className="rounded-lg border border-slate-300 px-4 py-2 text-sm font-semibold text-slate-800 hover:bg-slate-50"
          >
            Disconnect
          </button>
        </div>
        <p className="mt-2 text-xs text-slate-500">
          Reconnecting does not end a call in progress. The device keeps its controls until the
          server confirms the call has ended.
        </p>
      </section>

      <section className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
        <h2 className="text-sm font-semibold text-slate-900">All enrolled devices</h2>
        {devices.isLoading && <p className="mt-2 text-sm text-slate-500">Loading…</p>}
        {devices.data?.length === 0 && (
          <p className="mt-2 text-sm text-slate-500">No devices enrolled.</p>
        )}
        {devices.data && devices.data.length > 0 && (
          <ul className="mt-3 divide-y divide-slate-100 text-sm">
            {devices.data.map((entry) => (
              <li key={entry.id} className="flex flex-wrap items-center gap-3 py-2">
                <span className="font-medium text-slate-900">{entry.name}</span>
                <span className="text-slate-500">{entry.platform ?? 'unknown'}</span>
                <span className="font-mono text-xs text-slate-500">{entry.id.slice(0, 12)}…</span>
                <span className="text-xs text-slate-500">
                  {entry.credentialExpiresAt
                    ? `credential until ${new Date(entry.credentialExpiresAt).toLocaleTimeString()}`
                    : 'no live credential'}
                </span>
                <button
                  type="button"
                  disabled={busy === entry.id}
                  onClick={() => void revoke(entry.id)}
                  className="ml-auto rounded-md border border-rose-300 px-3 py-1 text-xs font-semibold text-rose-700 hover:bg-rose-50 disabled:opacity-50"
                >
                  {busy === entry.id ? 'Revoking…' : 'Revoke'}
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
        <h2 className="text-sm font-semibold text-slate-900">Audio</h2>
        <p className="mt-1 text-sm text-slate-600">
          Echo cancellation, noise suppression and automatic gain control are enabled by the browser
          through the audio constraints of the call itself. Microphone selection uses the
          browser&apos;s own device list, so a Bluetooth headset that disappears mid-call is handled
          by the operating system rather than by a stored device id that no longer exists.
        </p>
        <p className="mt-2 text-xs text-slate-500">
          Codec preference, in order:{' '}
          {(device.bootstrap?.registration?.codecPreferences ?? ['PCMU', 'OPUS']).join(', ')}. PCMU
          comes first because the carrier documents G.711u and not Opus, so PCMU end-to-end avoids
          transcoding.
        </p>
      </section>
    </div>
  );
}
