import { setIcon } from 'obsidian';

import { t } from '@/i18n/i18n';

const MATCH = 'claudian-find-match';
const CURRENT = 'claudian-find-current';

// Keep Markdown inline formatting searchable without joining unrelated paragraphs.
function findRanges(messages: HTMLElement, query: string, cache: WeakMap<Element, Range[]>): Range[] {
  const doc = messages.ownerDocument;
  const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu');
  const ranges: Range[] = [];
  const blocks = messages.querySelectorAll(
    '.claudian-message-content > .claudian-text-block, .claudian-user-message-preview > .claudian-text-block',
  );
  for (const block of Array.from(blocks)) {
    if (!block.closest('.claudian-message-user, .claudian-message-assistant')
      || block.closest('.claudian-completed-work, .claudian-subagent-transcript')) continue;
    const cached = cache.get(block);
    if (cached) {
      for (const range of cached) ranges.push(range);
      continue;
    }
    const startIndex = ranges.length;
    const walker = doc.createTreeWalker(block, NodeFilter.SHOW_TEXT);
    let group: Element | null = null;
    let text = '';
    let nodes: { node: Node; offset: number }[] = [];
    const flush = () => {
      let i = 0;
      for (const match of text.matchAll(pattern)) {
        const start = match.index;
        const end = start + match[0].length;
        while (nodes[i + 1]?.offset <= start) i++;
        const range = doc.createRange();
        range.setStart(nodes[i].node, start - nodes[i].offset);
        while (nodes[i + 1]?.offset < end) i++;
        range.setEnd(nodes[i].node, end - nodes[i].offset);
        ranges.push(range);
      }
      text = '';
      nodes = [];
    };
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const parent = node.parentElement;
      if (!parent || parent.closest('button, svg, [aria-hidden="true"], [hidden], .copy-code-button')) continue;
      const next = parent.closest('p, li, pre, td, th, h1, h2, h3, h4, h5, h6') ?? block;
      if (next !== group) flush();
      group = next;
      nodes.push({ node, offset: text.length });
      text += node.nodeValue;
    }
    flush();
    cache.set(block, ranges.slice(startIndex));
  }
  return ranges;
}

export class ConversationFind {
  private bar?: HTMLElement;
  private input?: HTMLInputElement;
  private counter?: HTMLElement;
  private previous?: HTMLElement;
  private observer?: MutationObserver;
  private timer?: number;
  private matches: Range[] = [];
  private index = -1;
  private query = '';
  private cache = new WeakMap<Element, Range[]>();
  private revealed = false;
  private readonly win: NonNullable<Document['defaultView']>;

  constructor(
    private messages: HTMLElement,
    private reveal: () => void,
    private pauseFollow: () => void,
  ) {
    this.win = messages.ownerDocument.defaultView!;
  }

  open(): void {
    if (this.input) {
      this.input.focus();
      this.input.select();
      return;
    }
    const doc = this.messages.ownerDocument;
    const active = doc.activeElement as HTMLElement;
    this.previous = active.closest?.('.claudian-conversation-header')
      ?.querySelector<HTMLElement>('.claudian-conversation-header-menu-action') ?? active;
    const labelId = 'claudian-find-landmark-label';
    const bar = this.messages.parentElement!.createDiv({
      cls: 'claudian-find', attr: { role: 'search', 'aria-labelledby': labelId },
    });
    bar.createSpan({ cls: 'claudian-sr-only', text: t('chat.find.label'), attr: { id: labelId } });
    this.bar = bar;
    this.messages.before(bar);
    setIcon(bar.createSpan({ cls: 'claudian-find-icon' }), 'search');
    const input = bar.createEl('input', {
      cls: 'claudian-find-input',
      attr: { type: 'search', placeholder: t('chat.find.label'), 'aria-label': t('chat.find.label'), spellcheck: 'false' },
    });
    this.input = input;
    this.counter = bar.createSpan({ cls: 'claudian-find-count', attr: { role: 'status', 'aria-live': 'polite' } });
    const button = (icon: string, label: string, action: () => void) => {
      const el = bar.createEl('button', {
        cls: 'claudian-find-button', attr: { type: 'button', 'aria-label': label, 'data-tooltip-position': 'bottom' },
      });
      setIcon(el, icon);
      el.addEventListener('click', action);
      return el;
    };
    button('chevron-up', t('chat.find.previous'), () => this.move(-1)).disabled = true;
    button('chevron-down', t('chat.find.next'), () => this.move(1)).disabled = true;
    button('x', t('common.close'), () => this.close());
    input.addEventListener('input', e => {
      if (!e.isComposing) this.refresh();
    });
    input.addEventListener('compositionend', () => this.refresh());
    bar.addEventListener('keydown', e => {
      if (e.isComposing) return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        input.select();
      }
      e.stopPropagation();
      if (e.key === 'Escape') {
        e.preventDefault();
        this.close();
      } else if (e.key === 'Enter' && e.target === input) {
        e.preventDefault();
        this.move(e.shiftKey ? -1 : 1);
      }
    });
    this.observer = new this.win.MutationObserver(records => {
      if (!this.query) return;
      let changed = false;
      for (const record of records) {
        const target = record.target;
        const element = target.nodeType === 1 ? target as Element : target.parentElement;
        const block = element?.closest('.claudian-text-block');
        if (block) {
          this.cache.delete(block);
          changed = true;
        } else if (record.type === 'childList') {
          const hasText = (node: Node) => node.nodeType === 1 && (
            (node as Element).matches('.claudian-text-block') || (node as Element).querySelector('.claudian-text-block')
          );
          changed ||= Array.from(record.addedNodes).some(hasText) || Array.from(record.removedNodes).some(hasText);
        }
      }
      if (!changed || this.timer !== undefined) return;
      this.timer = this.win.setTimeout(() => {
        this.timer = undefined;
        this.refresh();
      }, 120);
    });
    this.observer.observe(this.messages, { subtree: true, childList: true, characterData: true });
    input.focus();
  }

  private refresh(): void {
    const query = this.input?.value.trim() ?? '';
    if (query && !this.revealed) {
      this.revealed = true;
      this.reveal();
    }
    const reset = query !== this.query || this.index === -1;
    if (query !== this.query) this.cache = new WeakMap();
    this.query = query;
    this.clearHighlights();
    this.matches = query ? findRanges(this.messages, query, this.cache) : [];
    this.index = this.matches.length ? Math.min(reset ? 0 : this.index, this.matches.length - 1) : -1;
    this.highlight(MATCH, this.matches);
    this.bar?.querySelectorAll<HTMLButtonElement>('button').forEach((button, i) => {
      if (i < 2) button.disabled = this.index < 0;
    });
    this.show(reset);
  }

  private move(delta: number): void {
    if (!this.matches.length) return;
    this.unhighlight(CURRENT, [this.matches[this.index]]);
    this.index = (this.index + delta + this.matches.length) % this.matches.length;
    this.show(true);
  }

  private show(scroll: boolean): void {
    this.counter?.setText(this.query ? `${this.index + 1} / ${this.matches.length}` : '');
    const range = this.matches[this.index];
    if (!range) return;
    this.highlight(CURRENT, [range]);
    if (!scroll) return;
    this.pauseFollow();
    const parent = range.startContainer.parentElement;
    const preview = parent?.closest('.claudian-user-message-preview');
    preview?.parentElement?.querySelector<HTMLButtonElement>('.claudian-user-message-toggle[aria-expanded="false"]:not([hidden])')?.click();
    parent?.closest('details')?.setAttribute('open', '');
    const rect = range.getBoundingClientRect?.();
    if (!rect) return;
    const viewport = this.messages.getBoundingClientRect();
    this.messages.scrollTop += rect.top - viewport.top - (viewport.height - rect.height) / 2;
  }

  // Several chat panes may share a document. Remove only the ranges owned by this pane.
  private highlight(name: string, ranges: Range[]): void {
    const registry = this.win.CSS?.highlights;
    if (!registry || !ranges.length) return;
    let group = registry.get(name);
    if (!group) {
      group = new this.win.Highlight();
      group.priority = name === CURRENT ? 1 : 0;
      registry.set(name, group);
    }
    for (const range of ranges) group.add(range);
  }

  private unhighlight(name: string, ranges: Range[]): void {
    const registry = this.win.CSS?.highlights;
    const group = registry?.get(name);
    if (!group) return;
    for (const range of ranges) group.delete(range);
    if (!group.size) registry.delete(name);
  }

  private clearHighlights(): void {
    this.unhighlight(MATCH, this.matches);
    if (this.index >= 0) this.unhighlight(CURRENT, [this.matches[this.index]]);
  }

  close(restore = true): boolean {
    if (!this.bar) return false;
    this.observer?.disconnect();
    this.observer = undefined;
    this.win.clearTimeout(this.timer);
    this.timer = undefined;
    this.clearHighlights();
    this.matches = [];
    this.cache = new WeakMap();
    this.query = '';
    this.index = -1;
    this.revealed = false;
    this.bar.remove();
    this.bar = undefined;
    this.input = undefined;
    this.counter = undefined;
    if (restore && this.previous?.isConnected) this.previous.focus({ preventScroll: true });
    this.previous = undefined;
    return true;
  }
}
