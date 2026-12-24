/** Adjust the retained transcript, independently of the dock's workspace-relative position. */
export class ZenHistoryResize {
  private drag?: { id: number; startY: number; height: number; previous: number | null };
  private readonly events = new AbortController();
  private readonly observer?: ResizeObserver;

  constructor(
    private host: HTMLElement,
    private root: HTMLElement,
    private handle: HTMLElement,
    private history: HTMLElement,
    private height: number | null,
    private save: (height: number | null) => void,
    private place: () => void,
  ) {
    const { signal } = this.events;
    handle.addEventListener('pointerdown', event => {
      if (event.button !== 0 || this.drag) return;
      event.preventDefault();
      handle.focus({ preventScroll: true });
      handle.setPointerCapture(event.pointerId);
      this.drag = { id: event.pointerId, startY: event.clientY, height: this.current(), previous: this.height };
    }, { signal });
    handle.addEventListener('pointermove', event => {
      const drag = this.drag;
      if (!drag || event.pointerId !== drag.id) return;
      this.height = this.clamp(drag.height + drag.startY - event.clientY);
      this.render();
    }, { signal });
    handle.addEventListener('pointerup', event => {
      if (this.drag?.id !== event.pointerId) return;
      const previous = this.drag.previous;
      this.drag = undefined;
      if (this.height !== previous) save(this.height);
    }, { signal });
    handle.addEventListener('lostpointercapture', () => this.cancel(), { signal });
    handle.addEventListener('pointercancel', () => this.cancel(), { signal });
    handle.addEventListener('dblclick', () => this.commit(null), { signal });
    handle.addEventListener('keydown', event => {
      if (event.isComposing || !['ArrowUp', 'ArrowDown', 'Home', 'Escape'].includes(event.key)) return;
      if (event.key === 'Escape' && !this.drag) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.key === 'Escape') this.cancel();
      else if (!this.drag) this.commit(event.key === 'Home' ? null
        : this.clamp(this.current() + (event.key === 'ArrowUp' ? 16 : -16)));
    }, { signal });
    const Resize = host.ownerDocument.defaultView?.ResizeObserver;
    if (Resize) {
      this.observer = new Resize(() => this.render());
      this.observer.observe(host);
      this.observer.observe(root);
    }
    this.render();
  }

  private current(): number {
    return this.history.offsetHeight || this.height || 80;
  }

  private maximum(): number {
    const chrome = this.root.offsetHeight - this.history.offsetHeight;
    return Math.max(80, (this.host.clientHeight || this.host.ownerDocument.defaultView!.innerHeight) - chrome - 64);
  }

  private clamp(value: number): number {
    return Math.min(this.maximum(), Math.max(80, Math.round(value)));
  }

  private render(): void {
    // Read layout dimensions before mutating styles to avoid forced synchronous reflows.
    const max = this.maximum();
    const clamped = this.height === null ? null : Math.min(max, Math.max(80, Math.round(this.height)));
    const valueNow = clamped ?? this.current();
    if (clamped === null) this.root.style.removeProperty('--claudian-zen-history-height');
    else this.root.style.setProperty('--claudian-zen-history-height', clamped + 'px');
    this.handle.setAttribute('aria-valuemax', String(max));
    this.handle.setAttribute('aria-valuenow', String(valueNow));
    this.place();
  }

  private commit(value: number | null): void {
    this.height = value;
    this.render();
    this.save(value);
  }

  cancel(): boolean {
    if (!this.drag) return false;
    this.height = this.drag.previous;
    this.drag = undefined;
    this.render();
    return true;
  }

  destroy(): void {
    this.events.abort();
    this.observer?.disconnect();
  }
}
