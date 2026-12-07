import { checkDestination, type SoftphoneNumberDto } from '@pstn-twilio/shared';
import { useEffect, useMemo, useState } from 'react';

import { DialingScopeNotice, EmergencyNotice } from '../components/emergency-notice';
import { LinkStatusPill, linkHelp } from '../components/link-status';
import { useSoftphoneDevice } from '../hooks/use-softphone-device';

/**
 * The dialer.
 *
 * Two deliberate details:
 *
 *  1. The destination verdict shown under the field is produced by the **same pure
 *     policy module the API uses** (`softphone-dial-policy`), so the inline hint and
 *     the server's decision cannot drift. The server still re-checks; the client's copy
 *     is only ever cosmetic.
 *  2. The normalized `+1…` form is shown before dialling, so the NANPA reading of a
 *     bare 10-digit number is never silent.
 */
export function DialerPage() {
  const device = useSoftphoneDevice();
  const [destination, setDestination] = useState('');
  const [selectedNumberId, setSelectedNumberId] = useState<string>('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!device.initialized) void device.init();
  }, [device]);

  const numbers = device.bootstrap?.numbers ?? [];
  const activeNumber: SoftphoneNumberDto | undefined =
    numbers.find((number) => number.id === selectedNumberId) ?? numbers[0];

  useEffect(() => {
    if (!selectedNumberId && activeNumber) setSelectedNumberId(activeNumber.id);
  }, [activeNumber, selectedNumberId]);

  const verdict = useMemo(
    () => (destination.trim() ? checkDestination(destination) : null),
    [destination],
  );

  const canDial =
    Boolean(activeNumber) &&
    Boolean(verdict?.allowed) &&
    device.linkState === 'registered' &&
    device.call.state === 'none' &&
    !busy;

  async function dial() {
    if (!activeNumber) return;
    setBusy(true);
    try {
      await device.makeCall({ phoneNumberId: activeNumber.id, destination });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-6">
      <EmergencyNotice
        text={
          device.bootstrap?.emergencyNotice ?? 'Emergency calling is not available on this line.'
        }
      />

      <div className="grid gap-6 lg:grid-cols-2">
        <section className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
          <div className="flex items-center justify-between">
            <h2 className="text-lg font-semibold text-slate-900">Call</h2>
            <LinkStatusPill state={device.linkState} />
          </div>
          <p className="mt-1 text-xs text-slate-500">
            {device.linkDetail ?? linkHelp(device.linkState)}
          </p>

          {numbers.length === 0 ? (
            <p className="mt-4 rounded-md bg-amber-50 px-3 py-2 text-sm text-amber-900">
              No phone number is owned by this account yet. An operator has to add a BulkVS number
              before this portal can place calls.
            </p>
          ) : (
            <>
              <label
                className="mt-4 block text-sm font-medium text-slate-700"
                htmlFor="from-number"
              >
                Call from
              </label>
              <select
                id="from-number"
                value={activeNumber?.id ?? ''}
                onChange={(event) => setSelectedNumberId(event.target.value)}
                className="mt-1 w-full rounded-lg border-slate-300 text-sm shadow-sm focus:border-slate-900 focus:ring-slate-900"
              >
                {numbers.map((number) => (
                  <option key={number.id} value={number.id}>
                    {number.phoneNumberE164}
                    {number.friendlyName ? ` — ${number.friendlyName}` : ''}
                  </option>
                ))}
              </select>

              <label
                className="mt-4 block text-sm font-medium text-slate-700"
                htmlFor="destination"
              >
                Number to call
              </label>
              <input
                id="destination"
                value={destination}
                onChange={(event) => setDestination(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && canDial) void dial();
                }}
                inputMode="tel"
                autoComplete="off"
                placeholder="+1 212 555 0199"
                className="mt-1 w-full rounded-lg border-slate-300 font-mono text-lg shadow-sm focus:border-slate-900 focus:ring-slate-900"
              />

              {verdict && (
                <p
                  className={`mt-2 text-sm ${verdict.allowed ? 'text-emerald-700' : 'text-rose-700'}`}
                  data-testid="dial-verdict"
                >
                  {verdict.allowed ? `Will dial ${verdict.normalized}` : verdict.message}
                </p>
              )}

              <button
                type="button"
                disabled={!canDial}
                onClick={() => void dial()}
                className="mt-4 w-full rounded-lg bg-slate-900 px-4 py-2.5 text-sm font-semibold text-white hover:bg-slate-800 disabled:cursor-not-allowed disabled:bg-slate-300"
              >
                {busy ? 'Authorizing…' : 'Call'}
              </button>

              <div className="mt-3 space-y-1">
                <DialingScopeNotice />
                {device.linkState !== 'registered' && (
                  <p className="text-xs text-amber-800">
                    Calling is disabled until this device is registered.
                  </p>
                )}
              </div>
            </>
          )}

          {device.manualReconnectRequired && (
            <button
              type="button"
              onClick={() => void device.reconnect()}
              className="mt-4 rounded-lg border border-slate-300 px-4 py-2 text-sm font-semibold text-slate-800 hover:bg-slate-50"
            >
              Reconnect
            </button>
          )}

          {device.error && (
            <p className="mt-4 rounded-md bg-rose-50 px-3 py-2 text-sm text-rose-800">
              {device.error}
            </p>
          )}
        </section>

        <div className="space-y-4">
          <section className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
            <h3 className="text-sm font-semibold text-slate-900">Device</h3>
            <dl className="mt-2 space-y-1 text-sm text-slate-600">
              <div className="flex justify-between">
                <dt>SIP user</dt>
                <dd className="font-mono text-xs text-slate-800">{device.sipUsername ?? '—'}</dd>
              </div>
              <div className="flex justify-between">
                <dt>Credential expires</dt>
                <dd className="text-xs text-slate-800">
                  {device.credentialExpiresAt
                    ? new Date(device.credentialExpiresAt).toLocaleString()
                    : '—'}
                </dd>
              </div>
              <div className="flex justify-between">
                <dt>Microphone</dt>
                <dd className="text-xs text-slate-800">{device.micPermission}</dd>
              </div>
            </dl>
            {device.micError && <p className="mt-2 text-xs text-rose-700">{device.micError}</p>}
            {device.diagnosticNote && (
              <p className="mt-3 rounded-md bg-slate-50 px-3 py-2 text-xs text-slate-600">
                {device.diagnosticNote}
              </p>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}
