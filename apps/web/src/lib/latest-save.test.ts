/**
 * The status panel publishes as statuses are chosen. These are the rules that
 * make that feel instant: one save at a time, always ending on the newest
 * value, and never a retry storm against a failing sheet.
 */
import { describe, expect, it, vi } from 'vitest';

import { LatestSave } from './latest-save';

/** A save that stays pending until the test resolves it. */
function deferredSave() {
  const resolvers: Array<() => void> = [];
  const save = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        resolvers.push(resolve);
      }),
  );
  return { save, resolvers };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('LatestSave', () => {
  it('saves at once, with no delay', async () => {
    const save = vi.fn(async () => undefined);
    const saver = new LatestSave<string>({ save });
    saver.now('Voicemail');
    await flush();
    expect(save).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledWith('Voicemail');
  });

  it('collapses choices made while a save is running into one more save', async () => {
    const { save, resolvers } = deferredSave();
    const saver = new LatestSave<string>({ save });

    saver.now('Voicemail');
    await flush();
    saver.now('Not interested');
    saver.now('Voicemail');
    saver.now('Not interested');
    await flush();
    // Only the first save is running; the three clicks collapse into one.
    expect(save).toHaveBeenCalledTimes(1);

    resolvers.shift()!();
    await flush();
    expect(save).toHaveBeenCalledTimes(2);
    expect(save).toHaveBeenLastCalledWith('Not interested');
  });

  it('reports saving, saved and failed', async () => {
    const states: string[] = [];
    let fail = true;
    const saver = new LatestSave<string>({
      save: async (value) => {
        if (fail) throw new Error(`no: ${value}`);
        return undefined;
      },
      onChange: (state) => states.push(state),
    });

    saver.now('Voicemail');
    await flush();
    expect(states).toEqual(['saving', 'failed']);

    fail = false;
    saver.retry();
    await flush();
    expect(states).toEqual(['saving', 'failed', 'saving', 'saved']);
  });

  it('waits for a pause before saving a typed note', async () => {
    const save = vi.fn(async () => undefined);
    const saver = new LatestSave<string>({ save });

    saver.later('o', 20);
    saver.later('ow', 20);
    saver.later('own', 20);
    expect(save).not.toHaveBeenCalled();
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(save).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledWith('own');
  });

  it('saves immediately when a change arrives while the note is waiting', async () => {
    const save = vi.fn(async () => undefined);
    const saver = new LatestSave<string>({ save });

    saver.later('note', 1_000);
    saver.now('status');
    await flush();
    expect(save).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledWith('status');
  });

  it('drops a queued save when cancelled', async () => {
    const save = vi.fn(async () => undefined);
    const saver = new LatestSave<string>({ save });

    saver.later('note', 10);
    saver.cancel();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(save).not.toHaveBeenCalled();
  });
});
