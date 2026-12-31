import type { ZenPosition } from './ZenModeController';

/** Presentation-only drag/keyboard placement, stored relative to the workspace size. */
export class ZenPanelDock {
  private position: ZenPosition | null;
  private observer: ResizeObserver | null = null;
  private drag: { id: number; x: number; y: number; left: number; top: number; before: ZenPosition | null } | null = null;
  private currentLeft = 0;
  private currentTop = 0;
  private minimized = false;
  private refreshFrame: number | null = null;

  constructor(
    private readonly host: HTMLElement,
    private readonly root: HTMLElement,
    private readonly grip: HTMLButtonElement,
    position: ZenPosition | null,
    private readonly save: (position: ZenPosition | null) => void,
    private readonly getToolbar?: () => HTMLElement | undefined,
  ) {
    this.position = position;
    grip.addEventListener('pointerdown', this.onPointerDown);
    grip.addEventListener('keydown', this.onKeyDown);
    grip.addEventListener('dblclick', this.onHome);
    const Resize = host.ownerDocument.defaultView?.ResizeObserver;
    if (Resize) {
      this.observer = new Resize(() => this.scheduleRefresh());
      this.observer.observe(host);
      this.observer.observe(root);
    }
    host.ownerDocument.defaultView?.addEventListener('resize', this.onResize);
    this.refresh();
  }

  private scheduleRefresh(): void {
    if (this.minimized || this.refreshFrame !== null) return;
    const win = this.host.ownerDocument.defaultView;
    if (typeof win?.requestAnimationFrame !== 'function') {
      this.refresh();
      return;
    }
    this.refreshFrame = win.requestAnimationFrame(() => {
      this.refreshFrame = null;
      this.refresh();
    });
  }

  private geometry() {
    const host = this.host.getBoundingClientRect();
    const panel = this.root.getBoundingClientRect();
    return {
      host,
      panel,
      width: host.width, height: host.height,
      homeX: Math.max(8, (host.width - panel.width) / 2),
      homeY: Math.max(8, host.height - panel.height - 40),
      maxX: Math.max(8, host.width - panel.width - 8),
      maxY: Math.max(8, host.height - panel.height - 8),
    };
  }

  refresh(): void {
    if (this.minimized) return;
    // Batch all layout reads before mutating styles or classes to avoid forced reflows.
    const g = this.geometry();
    const toolbar = this.getToolbar?.()?.getBoundingClientRect();
    const header = this.root.querySelector('.claudian-zen-header')?.getBoundingClientRect();

    const left = Math.max(8, Math.min(g.maxX, g.homeX + (this.position?.x ?? 0) * g.width));
    const top = Math.max(8, Math.min(g.maxY, g.homeY + (this.position?.y ?? 0) * g.height));
    const bottom = Math.max(8, g.height - top - g.panel.height);
    this.currentLeft = left;
    this.currentTop = top;
    const targetRootTop = g.host.top + top;
    const deltaTop = Number.isFinite(g.panel.top) ? targetRootTop - g.panel.top : 0;

    if (this.position === null && !this.drag) {
      Object.assign(this.root.style, { left: '50%', top: 'auto', bottom: '40px', transform: 'translateX(-50%)' });
    } else {
      Object.assign(this.root.style, { left: `${left}px`, top: 'auto', bottom: `${bottom}px`, transform: 'none' });
    }

    const resolvedToolbar = toolbar && (!Number.isFinite(toolbar.top) || !Number.isFinite(toolbar.bottom))
      ? this.getToolbar?.()?.getBoundingClientRect()
      : toolbar;
    const toolbarDelta = resolvedToolbar === toolbar ? deltaTop : 0;
    const anchorTop = resolvedToolbar?.width && resolvedToolbar.height ? resolvedToolbar.top + toolbarDelta : targetRootTop;
    const anchorBottom = resolvedToolbar?.width && resolvedToolbar.height ? resolvedToolbar.bottom + toolbarDelta : targetRootTop + g.panel.height;
    const above = anchorTop - g.host.top;
    const below = g.host.bottom - anchorBottom;

    this.root.classList.toggle('opens-below', below > above);
    this.root.style.setProperty('--claudian-zen-menu-height', `${Math.max(0, Math.max(above, below) - 16)}px`);

    if (header) {
      const resolvedHeader = (!Number.isFinite(header.top) || !Number.isFinite(header.bottom))
        ? this.root.querySelector('.claudian-zen-header')?.getBoundingClientRect()
        : header;
      if (resolvedHeader) {
        const headerDelta = resolvedHeader === header ? deltaTop : 0;
        const headerTop = resolvedHeader.top + headerDelta;
        const headerBottom = resolvedHeader.bottom + headerDelta;
        const pickerAbove = headerTop - g.host.top;
        const pickerBelow = g.host.bottom - headerBottom;
        this.root.classList.toggle('picker-opens-below', pickerBelow > pickerAbove);
        this.root.style.setProperty('--claudian-zen-header-height', `${resolvedHeader.height}px`);
        this.root.style.setProperty('--claudian-zen-picker-height', `${Math.max(0, Math.max(pickerAbove, pickerBelow) - 16)}px`);
      }
    }
  }

  setMinimized(minimized: boolean): void {
    this.minimized = minimized;
    if (minimized) {
      if (this.drag) this.position = this.drag.before;
      this.endDrag();
      for (const property of ['left', 'top', 'bottom', 'transform']) {
        this.root.style.removeProperty(property);
      }
    } else {
      this.refresh();
    }
  }

  private move(left: number, top: number, persist: boolean): void {
    const g = this.geometry();
    left = Math.max(8, Math.min(g.maxX, left));
    top = Math.max(8, Math.min(g.maxY, top));
    const nearHome = Math.hypot(left - g.homeX, top - g.homeY) <= 32;
    this.root.classList.toggle('is-dock-target', nearHome && !!this.drag);
    this.position = nearHome && persist ? null : {
      x: g.width ? (left - g.homeX) / g.width : 0,
      y: g.height ? (top - g.homeY) / g.height : 0,
    };
    this.refresh();
    if (persist) this.save(this.position);
  }

  private onResize = (): void => this.scheduleRefresh();
  private onHome = (): void => {
    this.position = null;
    this.refresh();
    this.save(null);
  };

  private onKeyDown = (event: KeyboardEvent): void => {
    if (event.isComposing) return;
    if (event.key === 'Home') { event.preventDefault(); this.onHome(); return; }
    const delta = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[event.key];
    if (!delta) return;
    event.preventDefault();
    const step = event.shiftKey ? 64 : 16;
    this.move(this.currentLeft + delta[0] * step, this.currentTop + delta[1] * step, false);
    this.save(this.position);
  };

  private onPointerDown = (event: PointerEvent): void => {
    if (event.button !== 0 || this.drag) return;
    event.preventDefault();
    this.grip.focus();
    this.drag = { id: event.pointerId, x: event.clientX, y: event.clientY,
      left: this.currentLeft, top: this.currentTop, before: this.position };
    this.root.classList.add('is-dragging');
    this.grip.setPointerCapture?.(event.pointerId);
    const doc = this.root.ownerDocument;
    doc.addEventListener('pointermove', this.onPointerMove);
    doc.addEventListener('pointerup', this.onPointerUp);
    doc.addEventListener('pointercancel', this.onPointerCancel);
  };

  private onPointerMove = (event: PointerEvent): void => {
    const drag = this.drag;
    if (!drag || event.pointerId !== drag.id) return;
    this.move(drag.left + event.clientX - drag.x, drag.top + event.clientY - drag.y, false);
  };

  private onPointerUp = (event: PointerEvent): void => {
    if (!this.drag || event.pointerId !== this.drag.id) return;
    this.onPointerMove(event);
    this.move(this.currentLeft, this.currentTop, true);
    this.endDrag();
  };

  private onPointerCancel = (event: PointerEvent): void => {
    if (!this.drag || event.pointerId !== this.drag.id) return;
    this.position = this.drag.before;
    this.endDrag();
    this.refresh();
  };

  private endDrag(): void {
    if (this.drag && this.grip.hasPointerCapture?.(this.drag.id)) this.grip.releasePointerCapture(this.drag.id);
    this.drag = null;
    this.root.classList.remove('is-dragging', 'is-dock-target');
    const doc = this.root.ownerDocument;
    doc.removeEventListener('pointermove', this.onPointerMove);
    doc.removeEventListener('pointerup', this.onPointerUp);
    doc.removeEventListener('pointercancel', this.onPointerCancel);
  }

  destroy(): void {
    this.endDrag();
    if (this.refreshFrame !== null) {
      this.host.ownerDocument.defaultView?.cancelAnimationFrame?.(this.refreshFrame);
      this.refreshFrame = null;
    }
    this.observer?.disconnect();
    this.host.ownerDocument.defaultView?.removeEventListener('resize', this.onResize);
    this.grip.removeEventListener('pointerdown', this.onPointerDown);
    this.grip.removeEventListener('keydown', this.onKeyDown);
    this.grip.removeEventListener('dblclick', this.onHome);
  }
}
