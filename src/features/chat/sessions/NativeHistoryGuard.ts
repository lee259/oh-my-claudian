/** Serializes revision checks and keeps changed history stale until a reload succeeds. */
export class NativeHistoryGuard {
  private revision: string | null = null;
  private stale = false;
  private observedUnavailable = false;
  private flight: Promise<boolean> | null = null;

  constructor(
    private readonly read: () => Promise<string | null>,
    private readonly refresh: () => Promise<boolean>,
    private readonly refreshInitialRevision = false,
  ) {}

  check(): Promise<boolean> {
    if (this.flight) return this.flight;
    const flight = this.checkOnce().catch(() => false).finally(() => {
      if (this.flight === flight) this.flight = null;
    });
    this.flight = flight;
    return flight;
  }

  /** Records the revision written by Claudian itself so the next turn does not treat it as an external edit. */
  async observeCurrent(): Promise<void> {
    if (this.flight) return;
    try {
      const current = await this.read();
      if (this.flight || current === null) return;
      this.revision = current;
      this.stale = false;
      this.observedUnavailable = false;
    } catch {
      // Best effort: the next check() will re-read and refresh if needed.
    }
  }

  private async checkOnce(): Promise<boolean> {
    const current = await this.read();
    if (current === null) {
      if (this.revision === null) this.observedUnavailable = true;
      return this.revision === null && !this.stale;
    }
    if (this.revision === null && !this.stale && !this.observedUnavailable && !this.refreshInitialRevision) {
      this.revision = current;
      return true;
    }
    if (current !== this.revision) this.stale = true;
    if (!this.stale) return true;
    if (!await this.refresh()) return false;
    const after = await this.read();
    if (after === null || after !== current) return false;
    this.revision = after;
    this.stale = false;
    return true;
  }

}
