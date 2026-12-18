import type { AppTabManagerState } from '../../../core/providers/types';

type TimerHost = Pick<Window, 'clearTimeout' | 'setTimeout'>;

/**
 * Owns the latest tab snapshot and serializes persistence writes.
 */
export class TabStatePersistenceCoordinator {
  private timer: number | null = null;
  private latestSerialized: string | null = null;
  private acknowledgedSerialized: string | null = null;
  private writePromise: Promise<void> | null = null;
  private disposed = false;

  constructor(
    private readonly persist: (state: AppTabManagerState) => Promise<void>,
    private readonly timerHost: TimerHost = window,
    private readonly debounceMs = 300,
  ) {}

  update(state: AppTabManagerState): void {
    if (this.disposed) return;

    const serialized = JSON.stringify(state);
    this.latestSerialized = serialized;
    this.cancelTimer();

    if (this.writePromise || serialized === this.acknowledgedSerialized) return;
    this.timer = this.timerHost.setTimeout(() => {
      this.timer = null;
      void this.flush().catch(() => {
        // Keep the unacknowledged snapshot available for a later update or close flush.
      });
    }, this.debounceMs);
  }

  async flush(): Promise<void> {
    this.cancelTimer();

    // A pending write can still overwrite the previously acknowledged state.
    while (this.writePromise || this.latestSerialized !== this.acknowledgedSerialized) {
      if (!this.writePromise) {
        // Publish the shared write before calling a potentially reentrant storage adapter.
        this.writePromise = Promise.resolve().then(() => this.writeLatestUntilCurrent());
      }
      await this.writePromise;
    }
  }

  dispose(): void {
    this.disposed = true;
    this.cancelTimer();
  }

  private async writeLatestUntilCurrent(): Promise<void> {
    try {
      while (this.latestSerialized && this.latestSerialized !== this.acknowledgedSerialized) {
        const snapshot = this.latestSerialized;
        try {
          await this.persist(JSON.parse(snapshot) as AppTabManagerState);
          this.acknowledgedSerialized = snapshot;
        } catch (error) {
          // A failed save may have partially committed. Only retry automatically for a newer snapshot.
          this.acknowledgedSerialized = null;
          if (this.latestSerialized === snapshot) throw error;
        }
      }
    } finally {
      this.writePromise = null;
    }
  }

  private cancelTimer(): void {
    if (this.timer === null) return;
    this.timerHost.clearTimeout(this.timer);
    this.timer = null;
  }
}
