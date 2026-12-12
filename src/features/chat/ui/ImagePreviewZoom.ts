/** A transform relative to the CSS-fitted image in the center of the overlay. */
export class ImagePreviewZoom {
  private scale = 1;
  private x = 0;
  private y = 0;
  private drag: { id: number; x: number; y: number } | null = null;

  constructor(private readonly image: HTMLImageElement, private readonly overlay: HTMLElement) {
    image.draggable = false;
    image.addEventListener('dblclick', event => {
      event.preventDefault();
      if (this.scale > 1) this.reset();
      else this.zoom(2, event);
    });
    image.addEventListener('wheel', event => {
      event.preventDefault();
      event.stopPropagation();
      if (!event.deltaY) return;
      const delta = event.deltaMode === 0 ? event.deltaY : event.deltaY * 40;
      this.zoom(this.scale * Math.exp(-Math.max(-120, Math.min(120, delta)) / 400), event);
    }, { passive: false });
    image.addEventListener('pointerdown', event => {
      if (this.scale === 1 || event.button !== 0 || this.drag) return;
      this.drag = { id: event.pointerId, x: event.clientX - this.x, y: event.clientY - this.y };
      image.setPointerCapture?.(event.pointerId);
    });
    image.addEventListener('pointermove', event => {
      if (!this.drag || this.drag.id !== event.pointerId) return;
      this.move(event.clientX - this.drag.x, event.clientY - this.drag.y);
    });
    const endDrag = (event: PointerEvent) => {
      if (event.pointerId === this.drag?.id) this.drag = null;
    };
    image.addEventListener('pointerup', endDrag);
    image.addEventListener('pointercancel', endDrag);
    image.addEventListener('lostpointercapture', endDrag);
  }

  readonly reset = (): void => {
    this.drag = null;
    this.scale = 1;
    this.x = this.y = 0;
    this.image.style.removeProperty('transform');
    this.image.classList.remove('is-zoomed');
  };

  handleKey(event: KeyboardEvent): boolean {
    if (event.isComposing || event.ctrlKey || event.metaKey || event.altKey) return false;
    switch (event.key) {
      case '+':
      case '=': this.zoom(this.scale * 1.25); return true;
      case '-': this.zoom(this.scale / 1.25); return true;
      case '0': this.reset(); return true;
    }
    if (this.scale === 1) return false;
    switch (event.key) {
      case 'ArrowRight': this.move(this.x - 48, this.y); return true;
      case 'ArrowLeft': this.move(this.x + 48, this.y); return true;
      case 'ArrowUp': this.move(this.x, this.y + 48); return true;
      case 'ArrowDown': this.move(this.x, this.y - 48); return true;
      default: return false;
    }
  }

  private zoom(scale: number, anchor?: MouseEvent): void {
    if (scale <= 1) return this.reset();
    const viewport = this.overlay.getBoundingClientRect();
    const dx = anchor ? anchor.clientX - viewport.left - viewport.width / 2 : 0;
    const dy = anchor ? anchor.clientY - viewport.top - viewport.height / 2 : 0;
    const next = Math.min(16, scale);
    const ratio = next / this.scale;
    this.scale = next;
    this.drag = null;
    this.image.classList.add('is-zoomed');
    this.move(dx + (this.x - dx) * ratio, dy + (this.y - dy) * ratio);
  }

  private move(x: number, y: number): void {
    const viewport = this.overlay.getBoundingClientRect();
    const clamp = (offset: number, size: number, available: number) => {
      const limit = Math.max(0, (size * this.scale - available) / 2);
      return Math.max(-limit, Math.min(limit, offset));
    };
    this.x = clamp(x, this.image.offsetWidth, viewport.width);
    this.y = clamp(y, this.image.offsetHeight, viewport.height);
    this.image.style.transform = `translate(${this.x}px, ${this.y}px) scale(${this.scale})`;
  }
}
