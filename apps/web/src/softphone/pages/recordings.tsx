import { useQuery } from '@tanstack/react-query';

import { softphoneApi } from '../lib/softphone-api';

/**
 * Recordings.
 *
 * A recording is only playable once it has been uploaded and verified against its
 * stored size; until then it shows as awaiting upload rather than pretending to be
 * ready and then 404ing. Playback is authenticated on every request, so there is no
 * public media URL to leak.
 */
export function RecordingsPage() {
  const recordings = useQuery({
    queryKey: ['softphone', 'recordings'],
    queryFn: () => softphoneApi.recordings(),
    refetchInterval: 30_000,
  });

  return (
    <div className="space-y-4">
      <header>
        <h1 className="text-xl font-semibold text-slate-900">Recordings</h1>
        <p className="mt-1 text-sm text-slate-600">
          Recording is off unless an operator has enabled it for the number. Nothing is recorded by
          default, because consent rules differ by jurisdiction.
        </p>
      </header>

      {recordings.isLoading && <p className="text-sm text-slate-500">Loading…</p>}
      {recordings.isError && (
        <p className="rounded-md bg-rose-50 px-3 py-2 text-sm text-rose-800">
          Could not load recordings: {(recordings.error as Error).message}
        </p>
      )}

      {recordings.data?.length === 0 && (
        <p className="rounded-lg border border-dashed border-slate-300 px-4 py-8 text-center text-sm text-slate-500">
          No recordings yet.
        </p>
      )}

      {recordings.data && recordings.data.length > 0 && (
        <ul className="divide-y divide-slate-200 overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm">
          {recordings.data.map((recording) => (
            <li key={recording.id} className="flex flex-wrap items-center gap-3 px-4 py-3 text-sm">
              <span className="font-medium text-slate-900">
                {recording.kind === 'voicemail' ? 'Voicemail' : 'Call recording'}
              </span>
              <span className="text-slate-500">
                {new Date(recording.createdAt).toLocaleString()}
              </span>
              <span className="text-slate-600">
                {recording.durationSeconds === null ? '—' : `${recording.durationSeconds}s`}
              </span>
              <span className="text-xs text-slate-500">
                {recording.channels === 2 ? 'dual channel' : 'mono'}
              </span>
              <span className="ml-auto">
                {recording.playable ? (
                  // Plain <audio> with the authenticated URL: the browser sends the
                  // session cookie/bearer through the same request helper as the rest
                  // of the API, so no signed link has to exist.
                  <audio
                    controls
                    preload="none"
                    src={`/api/softphone/recordings/${encodeURIComponent(recording.id)}/media`}
                    className="h-8"
                  />
                ) : (
                  <span className="text-xs text-amber-700">
                    {recording.status === 'FAILED'
                      ? 'Upload failed — audio kept locally'
                      : 'Awaiting upload'}
                  </span>
                )}
              </span>
            </li>
          ))}
        </ul>
      )}

      <section className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
        <h2 className="text-sm font-semibold text-slate-900">Voicemail</h2>
        <p className="mt-1 text-sm text-slate-600">
          Voicemail messages appear here once their audio has been uploaded and verified.
          Transcription is not offered on this platform — there is no transcription processor, so no
          toggle is shown.
        </p>
      </section>
    </div>
  );
}
