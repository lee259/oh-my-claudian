import { scheduleAnimationFrame } from '../../../utils/animationFrame';
import type { TabBarItem, TabId } from './types';

const EXPANDED_TITLE_MAX_LENGTH = 32;
const TRUNCATED_TITLE_SUFFIX = '...';

/** Normalize the optional legacy integration field at the presentation boundary. */
function isTabWorking(item: { isWorking: boolean; isStreaming?: boolean }): boolean {
  return item.isWorking || item.isStreaming === true;
}

/** Callbacks for TabBar interactions. */
export interface TabBarCallbacks {
  onMove?: (id: TabId, target: TabId) => void;
  onMenu?: (item: TabBarItem, event: MouseEvent) => void;
  /** Called when a tab badge is clicked. */
  onTabClick: (tabId: TabId) => void;

  /** Called when the close button is clicked on a tab. */
  onTabClose: (tabId: TabId) => void;

  /** Called when the new tab button is clicked. */
  onNewTab: () => void;

  /** Called when badge title expansion state changes. */
  onTitleExpansionChanged?: (expandedTitleTabIds: TabId[]) => void;
}

export interface TabBarOptions {
  showTitlesByDefault?: boolean;
}

/**
 * TabBar renders minimal numbered badge navigation.
 */
export class TabBar {
  private containerEl: HTMLElement;
  private callbacks: TabBarCallbacks;
  private showTitlesByDefault: boolean;
  private draggedId: TabId | null = null;
  private expandedTitleTabIds = new Set<TabId>();
  private collapsedDefaultTitleTabIds = new Set<TabId>();
  private lastKnownScrollLeft = 0;
  private readonly handleScroll = (): void => {
    this.captureScrollPosition();
  };

  constructor(
    containerEl: HTMLElement,
    callbacks: TabBarCallbacks,
    options: TabBarOptions = {},
  ) {
    this.containerEl = containerEl;
    this.callbacks = callbacks;
    this.showTitlesByDefault = options.showTitlesByDefault === true;
    this.build();
  }

  /** Builds the tab bar UI. */
  private build(): void {
    this.containerEl.addClass('claudian-tab-badges');
    this.containerEl.addEventListener('scroll', this.handleScroll);
  }

  /**
   * Updates the tab bar with new tab data.
   * @param items Tab items to render.
   */
  update(items: TabBarItem[], showTitles = this.showTitlesByDefault): void {
    this.showTitlesByDefault = showTitles;
    this.draggedId = null;
    this.captureStableScrollPosition();
    this.pruneExpandedTitleState(items);

    const focused = this.containerEl.ownerDocument?.activeElement;
    const focusId = focused && this.containerEl.contains(focused) ? focused.getAttribute('data-tab-id') : null;
    // Clear existing badges
    this.containerEl.empty();

    // Render badges
    for (const item of items) {
      this.renderBadge(item);
    }

    this.restoreScrollPosition();
    if (this.callbacks.onMenu) {
      const badges = Array.from(this.containerEl.querySelectorAll<HTMLElement>('[data-tab-id]'));
      const next = badges.find(badge => badge.dataset.tabId === focusId);
      next?.focus({ preventScroll: true });
      const selected = next ?? badges.find(badge => badge.getAttribute('aria-pressed') === 'true');
      if (selected && this.containerEl.clientWidth) {
        const bounds = this.containerEl.getBoundingClientRect();
        const rect = selected.getBoundingClientRect();
        if (rect.left < bounds.left) this.containerEl.scrollLeft -= bounds.left - rect.left;
        else if (rect.right > bounds.right) this.containerEl.scrollLeft += rect.right - bounds.right;
        this.captureScrollPosition();
      }
    }
  }

  getExpandedTitleTabIds(): TabId[] {
    return Array.from(this.expandedTitleTabIds);
  }

  setExpandedTitleTabIds(tabIds: readonly TabId[]): void {
    this.expandedTitleTabIds = new Set(tabIds);
  }

  /** Renders a single tab badge. */
  private renderBadge(item: TabBarItem): void {
    // Determine state class (priority: active > attention > working > idle)
    let stateClass = 'claudian-tab-badge-idle';
    if (item.isActive) {
      stateClass = 'claudian-tab-badge-active';
    } else if (item.needsAttention) {
      stateClass = item.attention?.outcome === 'error'
        ? 'claudian-tab-badge-review-error'
        : 'claudian-tab-badge-attention';
    } else if (isTabWorking(item)) {
      stateClass = 'claudian-tab-badge-streaming';
    }

    const isTitleExpanded = item.hasLabel || this.isTitleExpanded(item.id);
    const badgeEl = this.containerEl.createDiv({
      cls: [
        'claudian-tab-badge',
        stateClass,
        isTitleExpanded ? 'claudian-tab-badge-expanded' : '',
      ].filter(Boolean).join(' '),
      text: this.getBadgeLabel(item),
    });

    // Obsidian uses aria-label for hover tooltips here; adding title causes duplicate tooltip text.
    badgeEl.setAttribute('aria-label', item.title);
    badgeEl.setAttribute('data-provider', item.providerId);
    badgeEl.setAttribute('data-title-expanded', isTitleExpanded ? 'true' : 'false');

    // Click handler to switch tab
    badgeEl.addEventListener('click', () => {
      this.captureScrollPosition();
      this.callbacks.onTabClick(item.id);
    });

    badgeEl.addEventListener('dblclick', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (!item.hasLabel) this.toggleBadgeTitle(item, badgeEl);
    });

    if (this.callbacks.onMove) {
      badgeEl.draggable = true;
      badgeEl.addEventListener('dragstart', event => {
        this.draggedId = item.id;
        if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move';
      });
      badgeEl.addEventListener('dragover', event => {
        if (!this.draggedId || this.draggedId === item.id) return;
        event.preventDefault();
        badgeEl.addClass('is-drop-target');
      });
      badgeEl.addEventListener('dragleave', () => badgeEl.removeClass('is-drop-target'));
      badgeEl.addEventListener('dragend', () => { this.draggedId = null; });
      badgeEl.addEventListener('drop', event => {
        const from = this.draggedId;
        this.draggedId = null;
        badgeEl.removeClass('is-drop-target');
        if (!from || from === item.id) return;
        event.preventDefault();
        event.stopPropagation();
        this.callbacks.onMove?.(from, item.id);
      });
    }
    if (this.callbacks.onMenu) {
      badgeEl.setAttribute('data-tab-id', item.id);
      badgeEl.setAttribute('role', 'button');
      badgeEl.setAttribute('tabindex', '0');
      badgeEl.setAttribute('aria-pressed', String(item.isActive));
      badgeEl.addEventListener('keydown', event => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          badgeEl.click();
        } else if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
          event.preventDefault();
          const { left, bottom } = badgeEl.getBoundingClientRect();
          const owner = badgeEl.ownerDocument.defaultView ?? window;
          this.callbacks.onMenu?.(item, new owner.MouseEvent('contextmenu', { clientX: left, clientY: bottom }));
        }
      });
      badgeEl.addEventListener('contextmenu', event => {
        event.preventDefault();
        event.stopPropagation();
        this.callbacks.onMenu?.(item, event);
      });
    } else if (item.canClose) {
      badgeEl.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        this.callbacks.onTabClose(item.id);
      });
    }
  }

  /** Destroys the tab bar. */
  destroy(): void {
    this.containerEl.empty();
    this.containerEl.removeClass('claudian-tab-badges');
    this.containerEl.removeEventListener('scroll', this.handleScroll);
    this.expandedTitleTabIds.clear();
    this.collapsedDefaultTitleTabIds.clear();
    this.lastKnownScrollLeft = 0;
  }

  captureScrollPosition(): void {
    this.lastKnownScrollLeft = this.containerEl.scrollLeft;
  }

  restoreScrollPosition(): void {
    const scrollLeft = this.lastKnownScrollLeft;
    this.containerEl.scrollLeft = scrollLeft;
    if (scrollLeft <= 0) return;

    scheduleAnimationFrame(() => {
      if (this.containerEl.scrollLeft !== 0) return;
      this.containerEl.scrollLeft = scrollLeft;
    }, this.containerEl.ownerDocument.defaultView ?? null);
  }

  private captureStableScrollPosition(): void {
    const currentScrollLeft = this.containerEl.scrollLeft;
    if (currentScrollLeft > 0 || this.lastKnownScrollLeft === 0) {
      this.lastKnownScrollLeft = currentScrollLeft;
    }
  }

  private pruneExpandedTitleState(items: TabBarItem[]): void {
    const visibleTabIds = new Set(items.map(item => item.id));
    for (const tabId of this.expandedTitleTabIds) {
      if (!visibleTabIds.has(tabId)) {
        this.expandedTitleTabIds.delete(tabId);
      }
    }
    for (const tabId of this.collapsedDefaultTitleTabIds) {
      if (!visibleTabIds.has(tabId)) {
        this.collapsedDefaultTitleTabIds.delete(tabId);
      }
    }
  }

  private toggleBadgeTitle(item: TabBarItem, badgeEl: HTMLElement): void {
    if (this.isTitleExpanded(item.id)) {
      if (this.showTitlesByDefault) {
        this.collapsedDefaultTitleTabIds.add(item.id);
      } else {
        this.expandedTitleTabIds.delete(item.id);
      }
    } else {
      if (this.showTitlesByDefault) {
        this.collapsedDefaultTitleTabIds.delete(item.id);
      } else {
        this.expandedTitleTabIds.add(item.id);
      }
    }

    const isTitleExpanded = item.hasLabel || this.isTitleExpanded(item.id);
    badgeEl.textContent = this.getBadgeLabel(item);
    badgeEl.toggleClass('claudian-tab-badge-expanded', isTitleExpanded);
    badgeEl.setAttribute('data-title-expanded', isTitleExpanded ? 'true' : 'false');
    this.callbacks.onTitleExpansionChanged?.(this.getExpandedTitleTabIds());
  }

  private getBadgeLabel(item: TabBarItem): string {
    if (!item.hasLabel && !this.isTitleExpanded(item.id)) {
      return String(item.index);
    }

    return this.truncateExpandedTitle(item.title);
  }

  private truncateExpandedTitle(title: string): string {
    const chars = Array.from(title);
    if (chars.length <= EXPANDED_TITLE_MAX_LENGTH) {
      return title;
    }

    return `${chars.slice(0, EXPANDED_TITLE_MAX_LENGTH - TRUNCATED_TITLE_SUFFIX.length).join('')}${TRUNCATED_TITLE_SUFFIX}`;
  }

  private isTitleExpanded(tabId: TabId): boolean {
    if (this.showTitlesByDefault) {
      return !this.collapsedDefaultTitleTabIds.has(tabId);
    }
    return this.expandedTitleTabIds.has(tabId);
  }
}
