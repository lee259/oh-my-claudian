export interface QuoteSourceEntry {
  readonly id: string;
  readonly index: number;
  readonly range: Range;
}

const HIGHLIGHT_NAME = 'claudian-quoted-source';

interface CssHighlightRegistry {
  set(name: string, highlight: unknown): void;
  delete(name: string): void;
}

const documentHighlightSources = new WeakMap<Document, Map<QuoteSourceMarkers, Range[]>>();

/**
 * Paints native CSS Custom Highlights (`::highlight(claudian-quoted-source)`)
 * and Codex-style numbered pin badges (`1`, `2`, ...) over quoted passages
 * inside `.claudian-messages`.
 */
export class QuoteSourceMarkers {
  private readonly layerEl: HTMLElement;
  private readonly pins = new Map<string, HTMLButtonElement>();
  private entries: QuoteSourceEntry[] = [];
  private resizeObserver: ResizeObserver | null = null;

  constructor(
    private readonly messagesEl: HTMLElement,
    private readonly onPinClick: (quoteId: string, pinEl: HTMLElement) => void,
  ) {
    this.layerEl = messagesEl.createDiv({ cls: 'claudian-quote-markers' });
    const win = messagesEl.ownerDocument?.defaultView;
    if (win?.ResizeObserver) {
      this.resizeObserver = new win.ResizeObserver(() => this.positionPins());
      this.resizeObserver.observe(messagesEl);
    }
  }

  getPinElement(quoteId: string): HTMLElement | null {
    return this.pins.get(quoteId) ?? null;
  }

  update(entries: readonly QuoteSourceEntry[]): void {
    const valid = entries.filter(entry => (
      !entry.range.collapsed
      && this.messagesEl.contains(entry.range.startContainer)
      && this.messagesEl.contains(entry.range.endContainer)
    ));
    if (valid.length === 0 && this.entries.length === 0 && this.pins.size === 0) {
      return;
    }
    if (this.layerEl.parentElement !== this.messagesEl) {
      this.messagesEl.appendChild(this.layerEl);
    }
    this.entries = valid;
    this.syncCssHighlight(valid.map(entry => entry.range));

    this.layerEl.replaceChildren();
    this.pins.clear();
    for (const entry of valid) {
      const pin = this.layerEl.createEl('button', {
        cls: 'claudian-quote-pin',
        text: String(entry.index),
        attr: { type: 'button', 'data-quote-id': entry.id },
      });
      pin.addEventListener('mousedown', event => event.preventDefault());
      pin.addEventListener('click', event => {
        event.preventDefault();
        event.stopPropagation();
        this.onPinClick(entry.id, pin);
      });
      this.pins.set(entry.id, pin);
    }
    this.positionPins();
  }

  dispose(): void {
    this.syncCssHighlight([]);
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.pins.clear();
    this.entries = [];
    this.layerEl.remove();
  }

  private syncCssHighlight(ranges: Range[]): void {
    const doc = this.messagesEl.ownerDocument;
    const win = doc.defaultView as (Window & {
      CSS?: { highlights?: CssHighlightRegistry };
      Highlight?: new (...ranges: Range[]) => unknown;
    }) | null;
    const registry = win?.CSS?.highlights;
    const HighlightCtor = win?.Highlight;
    if (!registry || !HighlightCtor) return;

    let sources = documentHighlightSources.get(doc);
    if (!sources) {
      sources = new Map();
      documentHighlightSources.set(doc, sources);
    }
    if (ranges.length === 0) {
      sources.delete(this);
    } else {
      sources.set(this, ranges);
    }

    const merged: Range[] = [];
    for (const active of sources.values()) {
      for (const range of active) {
        if (!range.collapsed) merged.push(range);
      }
    }
    if (merged.length === 0) {
      registry.delete(HIGHLIGHT_NAME);
    } else {
      registry.set(HIGHLIGHT_NAME, new HighlightCtor(...merged));
    }
  }

  private positionPins(): void {
    if (this.entries.length === 0) return;
    const hostRect = this.messagesEl.getBoundingClientRect();
    const scrollTop = this.messagesEl.scrollTop;
    const scrollLeft = this.messagesEl.scrollLeft;

    for (const entry of this.entries) {
      const pin = this.pins.get(entry.id);
      if (!pin) continue;
      const rects = typeof entry.range.getClientRects === 'function'
        ? Array.from(entry.range.getClientRects()).filter(r => r.width > 0 && r.height > 0)
        : [];
      const anchor = rects.at(-1);
      if (!anchor) {
        pin.hidden = true;
        continue;
      }
      pin.hidden = false;
      const left = Math.max(4, Math.min(anchor.right - hostRect.left + scrollLeft - 6, this.messagesEl.clientWidth - 24));
      const top = Math.max(4, anchor.top - hostRect.top + scrollTop - 12);
      pin.style.setProperty('--claudian-quote-pin-left', `${Math.round(left)}px`);
      pin.style.setProperty('--claudian-quote-pin-top', `${Math.round(top)}px`);
    }
  }
}
