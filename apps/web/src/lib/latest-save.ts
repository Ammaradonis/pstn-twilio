/**
 * Saving a value that changes while it is being saved.
 *
 * The Dial page's status panel publishes on every tag click, so a run of
 * choices can arrive faster than the sheet can be written. This runs one save
 * at a time and always ends on the newest value: a click made while a save is
 * in flight queues exactly one more save after it, and never more. Milliseconds
 * are the point — nothing waits for a delay it does not need.
 */

export type SaveState = 'idle' | 'saving' | 'saved' | 'failed';

export interface LatestSaveOptions<T> {
  save: (value: T) => Promise<void>;
  onChange?: (state: SaveState) => void;
}

export class LatestSave<T> {
  private running = false;
  private pending: { value: T } | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private state: SaveState = 'idle';

  constructor(private readonly options: LatestSaveOptions<T>) {}

  get saveState(): SaveState {
    return this.state;
  }

  /** Save this value now; if a save is running, the newest value follows it. */
  now(value: T): void {
    this.clearTimer();
    this.pending = { value };
    void this.drain();
  }

  /**
   * Save this value once `delayMs` passes without another call, so typing a note
   * costs one write rather than one per keystroke.
   */
  later(value: T, delayMs: number): void {
    this.pending = { value };
    if (this.running) return; // the running drain picks up the newest value
    this.clearTimer();
    this.timer = setTimeout(
      () => {
        this.timer = null;
        void this.drain();
      },
      Math.max(0, delayMs),
    );
  }

  /** Forget a queued value, e.g. when the panel goes away. */
  cancel(): void {
    this.clearTimer();
    this.pending = null;
  }

  /** Save the value again after a failure. */
  retry(): void {
    if (this.pending) void this.drain();
  }

  private clearTimer(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private setState(state: SaveState): void {
    if (this.state === state) return;
    this.state = state;
    this.options.onChange?.(state);
  }

  private async drain(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      while (this.pending) {
        const { value } = this.pending;
        this.pending = null;
        this.setState('saving');
        try {
          await this.options.save(value);
          this.setState('saved');
        } catch {
          // Keep the value so the user can retry it, and stop: a loopy retry
          // against a failing sheet would hide the error instead of showing it.
          this.pending = { value };
          this.setState('failed');
          return;
        }
      }
    } finally {
      this.running = false;
    }
  }
}
