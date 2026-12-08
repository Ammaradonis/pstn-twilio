import { useQuery } from '@tanstack/react-query';

import { SwCard, SwEmpty, SwError, SwPageHeader } from '../components/sw-ui';
import { useSwPhone } from '../hooks/use-sw-phone';
import { signalwireErrorText, swApi } from '../lib/sw-api';

/**
 * Recording is OFF on the SignalWire platform until a consent policy is approved, so
 * this page lists what exists (nothing) and says why, instead of offering a button that
 * would do nothing.
 */
export function SwRecordingsPage() {
  const available = useSwPhone((state) => state.bootstrap?.platform.recordingAvailable ?? false);
  const recordings = useQuery({
    queryKey: ['signalwire', 'recordings'],
    queryFn: swApi.recordings,
  });
  return (
    <div className="space-y-4">
      <SwPageHeader title="Recordings">
        SignalWire call recordings, stored separately from Twilio and BulkVS recordings.
      </SwPageHeader>
      {!available && (
        <SwCard title="Recording is turned off">
          <p className="text-sm text-slate-700">
            No SignalWire call is recorded. Recording needs an approved consent policy (announcement
            or two-party consent rules for the states you call) before it can be enabled, and it
            stays off until then.
          </p>
        </SwCard>
      )}
      {recordings.isError && (
        <SwError>Could not load recordings: {signalwireErrorText(recordings.error)}</SwError>
      )}
      {recordings.data?.length === 0 && <SwEmpty>No recordings.</SwEmpty>}
      {recordings.data && recordings.data.length > 0 && (
        <ul className="divide-y divide-slate-100 rounded-xl border border-slate-200 bg-white text-sm shadow-sm">
          {recordings.data.map((recording) => (
            <li key={recording.id} className="px-4 py-3">
              {new Date(recording.createdAt).toLocaleString()} · {recording.status}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
