import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';

import {
  formatSwNumber,
  SwButton,
  SwCard,
  SwEmpty,
  SwError,
  SwPageHeader,
} from '../components/sw-ui';
import { refreshSwBootstrap, useSwPhone } from '../hooks/use-sw-phone';
import { signalwireErrorText, swApi } from '../lib/sw-api';

export function SwSettingsPage() {
  const queryClient = useQueryClient();
  const bootstrap = useSwPhone((state) => state.bootstrap);
  const myDevice = useSwPhone((state) => state.deviceId);
  const settings = useQuery({ queryKey: ['signalwire', 'settings'], queryFn: swApi.settings });
  const devices = useQuery({ queryKey: ['signalwire', 'devices'], queryFn: swApi.devices });
  const blocked = useQuery({ queryKey: ['signalwire', 'blocked'], queryFn: swApi.blocked });
  const [blockNumber, setBlockNumber] = useState('');

  const update = useMutation({
    mutationFn: swApi.updateSettings,
    onSuccess: (next) => {
      queryClient.setQueryData(['signalwire', 'settings'], next);
      void refreshSwBootstrap();
    },
  });
  const revoke = useMutation({
    mutationFn: swApi.revokeDevice,
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['signalwire', 'devices'] }),
  });
  const block = useMutation({
    mutationFn: swApi.block,
    onSuccess: () => {
      setBlockNumber('');
      void queryClient.invalidateQueries({ queryKey: ['signalwire', 'blocked'] });
    },
  });
  const unblock = useMutation({
    mutationFn: swApi.unblock,
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['signalwire', 'blocked'] }),
  });

  const callerIds = bootstrap?.callerIds ?? [];

  return (
    <div className="space-y-4">
      <SwPageHeader title="Settings">Settings for the SignalWire line only.</SwPageHeader>
      {settings.isError && <SwError>{signalwireErrorText(settings.error)}</SwError>}
      {settings.data && (
        <SwCard title="Calling">
          <div className="space-y-3 text-sm">
            <label className="flex items-center gap-2">
              <span className="w-40 text-slate-600">Default caller ID</span>
              <select
                value={settings.data.defaultCallerIdId ?? ''}
                onChange={(e) => update.mutate({ defaultCallerIdId: e.target.value || null })}
                className="rounded-md border-slate-300 text-sm"
                disabled={callerIds.length === 0}
              >
                <option value="">{callerIds.length ? 'Ask each time' : 'None assigned'}</option>
                {callerIds.map((c) => (
                  <option key={c.id} value={c.id}>
                    {formatSwNumber(c.e164)}
                    {c.label ? ` — ${c.label}` : ''}
                  </option>
                ))}
              </select>
            </label>
            {callerIds.map((c) => (
              <p key={c.id} className="text-xs text-slate-500">
                {formatSwNumber(c.e164)}:{' '}
                {c.kind === 'VERIFIED' ? 'verified caller ID' : 'SignalWire number'}; SignalWire
                documents STIR/SHAKEN attestation {c.documentedAttestation} for this kind (not
                measured){c.gatewayConfigured ? '' : '; no gateway yet'}.
              </p>
            ))}
            <label className="flex items-center gap-2">
              <span className="w-40 text-slate-600">Do not disturb</span>
              <input
                type="checkbox"
                checked={settings.data.doNotDisturb}
                onChange={(e) => update.mutate({ doNotDisturb: e.target.checked })}
              />
              <span className="text-xs text-slate-500">
                Applies to inbound calls once an inbound number exists.
              </span>
            </label>
            <p className="text-xs text-slate-500">
              Call recording: off (needs an approved consent policy). Voicemail: unavailable (no
              inbound number).
            </p>
            {update.isError && <SwError>{signalwireErrorText(update.error)}</SwError>}
          </div>
        </SwCard>
      )}

      <SwCard title="Devices">
        {devices.isError && <SwError>{signalwireErrorText(devices.error)}</SwError>}
        {devices.data?.length === 0 && <SwEmpty>No devices.</SwEmpty>}
        <ul className="divide-y divide-slate-100 text-sm">
          {devices.data?.map((device) => (
            <li key={device.id} className="flex flex-wrap items-center gap-3 py-2">
              <div>
                <p className="font-medium text-slate-900">
                  {device.name}
                  {device.id === myDevice ? ' (this browser)' : ''}
                </p>
                <p className="text-xs text-slate-500">
                  {device.revokedAt
                    ? `Revoked ${new Date(device.revokedAt).toLocaleString()}`
                    : `Last registered ${device.lastRegisteredAt ? new Date(device.lastRegisteredAt).toLocaleString() : 'never'} · ${device.linkState ?? 'unknown'}`}
                </p>
              </div>
              {!device.revokedAt && (
                <div className="ml-auto">
                  <SwButton
                    onClick={() =>
                      window.confirm(
                        `Revoke ${device.name}? It loses its SignalWire registration at once.`,
                      ) && revoke.mutate(device.id)
                    }
                  >
                    Revoke
                  </SwButton>
                </div>
              )}
            </li>
          ))}
        </ul>
        {revoke.isError && <SwError>{signalwireErrorText(revoke.error)}</SwError>}
      </SwCard>

      <SwCard title="Blocked callers">
        <p className="mb-2 text-xs text-slate-500">
          Stored now; enforced on inbound calls once an inbound number exists.
        </p>
        <form
          className="flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (blockNumber.trim()) block.mutate(blockNumber);
          }}
        >
          <input
            value={blockNumber}
            onChange={(e) => setBlockNumber(e.target.value.slice(0, 40))}
            placeholder="Number to block"
            aria-label="Number to block"
            className="rounded-md border-slate-300 text-sm"
          />
          <SwButton type="submit" disabled={!blockNumber.trim() || block.isPending}>
            Block
          </SwButton>
        </form>
        {block.isError && (
          <div className="mt-2">
            <SwError>{signalwireErrorText(block.error)}</SwError>
          </div>
        )}
        <ul className="mt-2 divide-y divide-slate-100 text-sm">
          {blocked.data?.map((entry) => (
            <li key={entry.e164} className="flex items-center py-2">
              {formatSwNumber(entry.e164)}
              <span className="ml-auto">
                <SwButton onClick={() => unblock.mutate(entry.e164)}>Unblock</SwButton>
              </span>
            </li>
          ))}
        </ul>
      </SwCard>
    </div>
  );
}
