/** Whether a nested region can consume this input before it reaches its parent. */
export function isNestedScrollEvent(event: Event, container: HTMLElement): boolean {
  const selectors = '.claudian-thinking-content, .claudian-streaming-work-history, .claudian-completed-work-history, .claudian-activity-phase-details, .claudian-tool-content, .claudian-tool-full-output, .claudian-write-edit-content, .claudian-diff-note-input, .claudian-subagent-content, .claudian-subagent-tool-content, pre';
  let region = (event.target as Element | null)?.closest?.<HTMLElement>(selectors);
  while (region && region !== container) {
    const deltaY = event.type === 'wheel' ? (event as WheelEvent).deltaY : 0;
    const canConsume = !deltaY || (deltaY < 0
      ? region.scrollTop > 0
      : region.scrollTop + region.clientHeight < region.scrollHeight);
    const overflow = region.ownerDocument?.defaultView?.getComputedStyle?.(region).overflowY;
    const canScroll = overflow === undefined || /^(auto|scroll|overlay)$/.test(overflow);
    if (canScroll && region.scrollHeight > region.clientHeight && canConsume) return true;
    region = region.parentElement?.closest?.<HTMLElement>(selectors);
  }
  return false;
}

/** Tracks user intent independently of content growth in a bounded viewport. */
export class ScrollFollowController {
  scrollTop: number;
  following: boolean;
  version = 0;
  private readonly contentObserver?: MutationObserver;
  private readonly sizeObserver?: ResizeObserver;
  private readonly intentEvents = ['wheel', 'touchmove', 'pointerdown', 'keydown'] as const;
  private growthFrame: number | null = null;

  constructor(
    readonly element: HTMLElement,
    previous?: { scrollTop: number; following: boolean },
    private readonly isAutoScrollEnabled: () => boolean = () => true,
  ) {
    this.scrollTop = previous?.scrollTop ?? element.scrollTop;
    this.following = previous?.following
      ?? (element.scrollHeight - element.scrollTop - element.clientHeight <= 20);
    const ownerWindow = element.ownerDocument?.defaultView;
    const followGrowth = () => {
      if (element.isConnected && !element.hidden && this.following && this.isAutoScrollEnabled()) this.restore(true);
    };
    const scheduleFollowGrowth = () => {
      if (this.growthFrame !== null) return;
      if (typeof ownerWindow?.requestAnimationFrame !== 'function') {
        followGrowth();
        return;
      }
      this.growthFrame = ownerWindow.requestAnimationFrame(() => {
        this.growthFrame = null;
        followGrowth();
      });
    };
    const Resize = ownerWindow?.ResizeObserver;
    if (Resize) this.sizeObserver = new Resize(scheduleFollowGrowth);
    const observeSizes = () => {
      this.sizeObserver?.disconnect();
      this.sizeObserver?.observe(element);
      for (const child of Array.from(element.children)) this.sizeObserver?.observe(child);
    };
    const Mutation = ownerWindow?.MutationObserver;
    if (Mutation) {
      this.contentObserver = new Mutation(records => {
        if (records.some(record => record.type === 'childList' && record.target === element)) observeSizes();
        scheduleFollowGrowth();
      });
      this.contentObserver.observe(element, { childList: true, subtree: true, characterData: true });
    }
    observeSizes();
    element.addEventListener('scroll', this.handleScroll, { passive: true });
    for (const event of this.intentEvents) {
      element.addEventListener(event, this.handleIntent, { passive: true });
    }
  }

  private readonly handleScroll = (): void => { this.capture(); };

  private readonly handleIntent = (event: Event): void => {
    const target = event.target as HTMLElement | null;
    if (isNestedScrollEvent(event, this.element)) return;
    if (event.type === 'pointerdown') {
      if (target?.closest?.('button, a, input, textarea, select, [role="button"], [role="link"]')) return;
    }
    if (event.type === 'keydown') {
      const key = (event as KeyboardEvent).key.toLowerCase();
      if (!['arrowup', 'arrowdown', 'pageup', 'pagedown', 'home', 'end', ' '].includes(key)) return;
      if (target?.matches?.('input, textarea, select, button, a, [role="button"]') || target?.isContentEditable) return;
    }
    this.scrollTop = this.element.scrollTop;
    this.following = false;
    this.version++;
  };

  capture(): void {
    const { scrollTop, scrollHeight, clientHeight } = this.element;
    if (scrollTop === this.scrollTop) return;
    const atBottom = scrollHeight - scrollTop - clientHeight <= 20;
    // A paused reader must actually move down to resume. A stale scroll event
    // or a small upward move near the bottom cannot revoke their intent.
    if (this.following || (scrollTop > this.scrollTop && atBottom)) this.following = atBottom;
    this.scrollTop = scrollTop;
  }

  resume(): void {
    this.following = true;
    this.version++;
  }

  restore(enabled: boolean): void {
    this.element.scrollTop = enabled && this.following ? this.element.scrollHeight : this.scrollTop;
    this.scrollTop = this.element.scrollTop;
  }

  dispose(): void {
    if (this.growthFrame !== null) {
      this.element.ownerDocument?.defaultView?.cancelAnimationFrame?.(this.growthFrame);
      this.growthFrame = null;
    }
    this.contentObserver?.disconnect();
    this.sizeObserver?.disconnect();
    this.element.removeEventListener('scroll', this.handleScroll);
    for (const event of this.intentEvents) this.element.removeEventListener(event, this.handleIntent);
  }
}
