import type { UseSoftphoneDevice } from '../hooks/use-softphone-device';

/**
 * Microphone and speaker choice. Works before and during a call: a new
 * microphone replaces the one on a live call without renegotiating, and a new
 * speaker takes over the call audio at once. A browser that cannot route audio
 * to a chosen speaker (Safari, Firefox) says so instead of offering a dead list.
 */
export function AudioDevices({ device }: { device: UseSoftphoneDevice }) {
  const micReady = device.micPermission === 'granted';
  const selectClass =
    'mt-1 w-full rounded-lg border-slate-300 py-1.5 pl-2 pr-8 text-sm shadow-sm focus:border-slate-900 focus:ring-slate-900 disabled:cursor-not-allowed disabled:bg-slate-50 disabled:text-slate-400';

  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <div>
        <label htmlFor="softphone-microphone" className="text-xs font-medium text-slate-600">
          Microphone
        </label>
        <select
          id="softphone-microphone"
          value={device.selectedInputId ?? ''}
          disabled={!micReady}
          onChange={(event) => void device.selectMicrophone(event.target.value || null)}
          className={selectClass}
        >
          <option value="">System default</option>
          {device.audioInputs
            .filter((input) => input.id !== 'default')
            .map((input) => (
              <option key={input.id} value={input.id}>
                {input.label}
              </option>
            ))}
        </select>
        {!micReady && (
          <p className="mt-1 text-xs text-slate-500">Available once the microphone is allowed.</p>
        )}
      </div>
      <div>
        <label htmlFor="softphone-speaker" className="text-xs font-medium text-slate-600">
          Speaker
        </label>
        <select
          id="softphone-speaker"
          value={device.selectedOutputId ?? ''}
          disabled={!device.outputSelectable}
          onChange={(event) => void device.selectSpeaker(event.target.value || null)}
          className={selectClass}
        >
          <option value="">System default</option>
          {device.outputSelectable &&
            device.audioOutputs
              .filter((output) => output.id !== 'default')
              .map((output) => (
                <option key={output.id} value={output.id}>
                  {output.label}
                </option>
              ))}
        </select>
        {!device.outputSelectable && (
          <p className="mt-1 text-xs text-slate-500">
            This browser plays calls on the system speaker; it cannot choose another.
          </p>
        )}
      </div>
    </div>
  );
}
