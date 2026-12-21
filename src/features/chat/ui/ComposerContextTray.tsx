import { createPreactRoot, type PreactRoot } from '@/shared/ui/PreactRoot';

import {
  cancelScheduledAnimationFrame,
  scheduleAnimationFrame,
  type ScheduledAnimationFrame,
} from '../../../utils/animationFrame';
import { ComposerContextTrayView, ComposerLinkedNote, type ContextTrayLayout } from './ComposerContextTrayView';

export type ComposerContextSlot =
  | 'current-note'
  | 'files'
  | 'external-contexts'
  | 'message-quotes'
  | 'diff-notes'
  | 'editor-selection'
  | 'browser-selection'
  | 'canvas-selection'
  | 'images';

export type ComposerContextItemKind = 'note' | 'file' | 'folder' | 'selection' | 'image';

export interface ComposerContextPreview {
  heading: string;
  content: string;
  imageSrc?: string;
  deleteLabel: string;
  onDelete: () => void;
  sourceAction?: { label: string; onOpen: () => void };
}

export interface ComposerContextItem {
  id: string;
  kind: ComposerContextItemKind;
  label: string;
  detail?: string;
  icon?: string;
  title?: string;
  ariaLabel?: string;
  removeLabel?: string;
  preview?: ComposerContextPreview;
  onActivate?: (event: MouseEvent) => void;
  onRemove?: () => void;
}

export interface ComposerContextTrayOptions {
  noteHost?: HTMLElement;
  onDidChange?: () => void;
}

const SLOT_ORDER: readonly ComposerContextSlot[] = [
  'current-note',
  'editor-selection',
  'browser-selection',
  'canvas-selection',
  'files',
  'external-contexts',
  'message-quotes',
  'diff-notes',
  'images',
];

function samePresentation(left: readonly ComposerContextItem[], right: readonly ComposerContextItem[]): boolean {
  return left.length === right.length && left.every((item, index) => {
    const next = right[index];
    return item.id === next.id && item.kind === next.kind && item.label === next.label && item.detail === next.detail
      && item.icon === next.icon && item.title === next.title && item.ariaLabel === next.ariaLabel
      && item.removeLabel === next.removeLabel && Boolean(item.onActivate) === Boolean(next.onActivate)
      && Boolean(item.onRemove) === Boolean(next.onRemove)
      && item.preview?.heading === next.preview?.heading && item.preview?.content === next.preview?.content
      && item.preview?.imageSrc === next.preview?.imageSrc
      && item.preview?.deleteLabel === next.preview?.deleteLabel
      && item.preview?.sourceAction?.label === next.preview?.sourceAction?.label
      && Boolean(item.preview) === Boolean(next.preview);
  });
}

const ROW_OVERLAP_TOLERANCE = 1;

interface ContextTrayRow {
  top: number;
  bottom: number;
  firstIndex: number;
  lastIndex: number;
}

/**
 * Owns composer context layout while context managers retain their data and behavior.
 */
export class ComposerContextTray {
  private readonly containerEl: HTMLElement;
  private readonly options: ComposerContextTrayOptions;
  private readonly root: PreactRoot;
  private readonly noteRoot?: PreactRoot;
  private layout: ContextTrayLayout = { hiddenIndices: new Set(), showMore: false, expanded: false };
  private destroyed = false;
  private readonly itemsBySlot = new Map<ComposerContextSlot, ComposerContextItem[]>();
  private resizeObserver: ResizeObserver | null = null;
  private pendingLayout: ScheduledAnimationFrame | null = null;
  private expanded = false;

  constructor(containerEl: HTMLElement, options: ComposerContextTrayOptions = {}) {
    this.containerEl = containerEl;
    this.options = options;
    this.containerEl.addClass('claudian-context-row');
    this.root = createPreactRoot(containerEl);
    if (options.noteHost) this.noteRoot = createPreactRoot(options.noteHost);
    this.observeSize();
    this.render();
  }

  setItems(slot: ComposerContextSlot, items: readonly ComposerContextItem[]): void {
    if (this.destroyed) return;
    const previous = this.itemsBySlot.get(slot) ?? [];
    const unchanged = samePresentation(previous, items);
    if (items.length === 0) {
      this.itemsBySlot.delete(slot);
    } else {
      this.itemsBySlot.set(slot, [...items]);
    }
    if (slot === 'current-note' && this.noteRoot) {
      this.noteRoot.render(<ComposerLinkedNote item={items[0]} />);
      if (!unchanged) this.options.onDidChange?.();
      return;
    }
    if (unchanged) {
      this.renderView();
      return;
    }
    this.expanded = false;
    this.render();
  }

  clearItems(slot: ComposerContextSlot): void {
    if (this.itemsBySlot.has(slot)) this.setItems(slot, []);
  }

  hasExplicitContext(): boolean {
    return Array.from(this.itemsBySlot.keys()).some(slot => slot !== 'current-note');
  }

  refreshLayout(): void {
    if (this.destroyed) return;
    const chips = Array.from(
      this.containerEl.querySelectorAll<HTMLElement>('.claudian-context-chip')
    );
    const moreButton = this.containerEl.querySelector<HTMLElement>('.claudian-context-more');
    if (!moreButton || chips.length === 0) return;

    // Let Preact reveal the chips for measurement. Each group keeps its first visual row.
    const hiddenIndices = new Set<number>();
    const present = (showMore: boolean) => {
      this.layout = { hiddenIndices: new Set(hiddenIndices), showMore, expanded: this.expanded };
      this.renderView();
    };
    if (this.layout.showMore) present(false);
    const imageCount = this.itemsBySlot.get('images')?.length ?? 0;
    const firstImage = imageCount ? chips.length - imageCount : -1;
    const groups = firstImage > 0 ? [chips.slice(0, firstImage), chips.slice(firstImage)] : [chips];
    let offset = 0;
    let lastRow: ContextTrayRow | undefined;
    for (const group of groups) {
      const row = this.getRows(group)[0];
      lastRow = { ...row, firstIndex: offset + row.firstIndex, lastIndex: offset + row.lastIndex };
      for (let i = row.lastIndex + 1; i < group.length; i++) hiddenIndices.add(offset + i);
      offset += group.length;
    }
    const overflow = hiddenIndices.size > 0;
    if (!overflow) this.expanded = false;
    if (this.expanded) hiddenIndices.clear();
    present(overflow);
    // Measure the actual localized count, including any extra digit after hiding another chip.
    if (overflow && !this.expanded && lastRow) {
      let last = lastRow.lastIndex;
      while (last > lastRow.firstIndex && moreButton.offsetTop >= lastRow.bottom) {
        hiddenIndices.add(last--);
        present(true);
      }
    }
    this.containerEl.toggleClass('claudian-context-row--expanded', this.expanded);
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    if (this.pendingLayout) {
      cancelScheduledAnimationFrame(this.pendingLayout);
      this.pendingLayout = null;
    }
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.itemsBySlot.clear();
    this.root.unmount();
    this.noteRoot?.unmount();
    this.containerEl.removeClass('has-content');
    this.containerEl.removeClass('claudian-context-row--expanded');
  }

  private render(): void {
    if (this.destroyed) return;
    this.layout = { hiddenIndices: new Set(), showMore: false, expanded: false };
    this.containerEl.removeClass('claudian-context-row--expanded');
    this.renderView();
    this.options.onDidChange?.();
    this.scheduleLayout();
  }

  private renderView(): void {
    const entries = SLOT_ORDER.filter(slot => !this.noteRoot || slot !== 'current-note').flatMap(slot =>
      (this.itemsBySlot.get(slot) ?? []).map(item => ({ item, slot }))
    );
    this.containerEl.toggleClass('has-content', entries.length > 0);
    this.root.render(
      <ComposerContextTrayView
        entries={entries}
        layout={this.layout}
        onToggleMore={() => {
          this.expanded = !this.expanded;
          this.refreshLayout();
          this.options.onDidChange?.();
        }}
        onAlignPreview={chip => this.alignPreview(chip)}
      />
    );
  }

  private alignPreview(chip: HTMLElement): void {
    const trayRect = this.containerEl.getBoundingClientRect();
    const chipRect = chip.getBoundingClientRect();
    const previewWidth = Math.min(760, Math.max(0, trayRect.width - 20));
    const centeredLeft = chipRect.left - trayRect.left + chipRect.width / 2 - previewWidth / 2;
    const left = Math.min(Math.max(centeredLeft, 10), Math.max(10, trayRect.width - previewWidth - 10));
    const chipOffset = chipRect.left - trayRect.left;
    chip.style.setProperty('--claudian-context-preview-left', `${Math.round(left - chipOffset)}px`);
  }

  private getRows(chips: readonly HTMLElement[]): ContextTrayRow[] {
    const rows: ContextTrayRow[] = [];
    for (const [index, chip] of chips.entries()) {
      const top = chip.offsetTop;
      const height = chip.offsetHeight > 0 ? chip.offsetHeight : 1;
      const bottom = top + height;
      const row = rows.find(candidate =>
        top < candidate.bottom + ROW_OVERLAP_TOLERANCE
        && bottom > candidate.top - ROW_OVERLAP_TOLERANCE
      );
      if (row) {
        row.top = Math.min(row.top, top);
        row.bottom = Math.max(row.bottom, bottom);
        row.lastIndex = index;
      } else {
        rows.push({ top, bottom, firstIndex: index, lastIndex: index });
      }
    }
    return rows.sort((left, right) => left.top - right.top);
  }

  private scheduleLayout(): void {
    if (this.destroyed) return;
    if (this.pendingLayout) {
      cancelScheduledAnimationFrame(this.pendingLayout);
    }
    this.pendingLayout = scheduleAnimationFrame(() => {
      this.pendingLayout = null;
      this.refreshLayout();
    }, this.containerEl.ownerDocument.defaultView);
  }

  private observeSize(): void {
    const ResizeObserverConstructor = this.containerEl.ownerDocument.defaultView?.ResizeObserver;
    if (typeof ResizeObserverConstructor !== 'function') return;

    this.resizeObserver = new ResizeObserverConstructor(() => this.scheduleLayout());
    this.resizeObserver.observe(this.containerEl);
  }
}
