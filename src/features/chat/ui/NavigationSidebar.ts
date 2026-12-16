import { type App, Scope, setIcon } from 'obsidian';

import { t } from '@/i18n/i18n';

import {
  cancelScheduledAnimationFrame,
  scheduleAnimationFrame,
  type ScheduledAnimationFrame,
} from '../../../utils/animationFrame';
import { formatConversationDirectoryTitle } from '../utils/conversationDirectoryTitle';

export type NavigationScrollIntent = 'away' | 'bottom';

/**
 * Floating sidebar for navigating chat history.
 * Provides quick access to top/bottom and previous/next user messages.
 */
export class NavigationSidebar {
  private container: HTMLElement;
  private topBtn: HTMLButtonElement;
  private prevBtn: HTMLButtonElement;
  private tocBtn: HTMLButtonElement;
  private nextBtn: HTMLButtonElement;
  private bottomBtn: HTMLButtonElement;
  private tocPopover: HTMLElement | null = null;
  private readonly directoryItems = new Map<HTMLElement, HTMLButtonElement>();
  private scrollHandler: () => void = () => {};
  private outsideClickHandler: ((event: MouseEvent) => void) | null = null;
  private mutationObserver: MutationObserver | null = null;
  private titleObserver: MutationObserver | null = null;
  private contentResizeObserver: ResizeObserver | null = null;
  private pendingVisibilityFrame: ScheduledAnimationFrame | null = null;
  private scrollIdleTimer: ReturnType<typeof setTimeout> | null = null;
  private lastLayout?: { height: number; below: number; unread: boolean };
  private isVisible: boolean | null = null;
  private directoryScope: Scope | null = null;
  private readonly directoryKeyDown = (event: KeyboardEvent): void => {
    if (!this.tocPopover || event.isComposing) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      this.closeDirectory(true);
      return;
    }
    const active = this.tocPopover.ownerDocument.activeElement;
    if (!active?.classList.contains('claudian-nav-toc-item') || !this.tocPopover.contains(active)) return;

    // Directory buttons are direct siblings, including after history inserts and removals.
    const list = active.parentElement;
    if (!list) return;
    let next: Element | null;
    switch (event.key) {
      case 'ArrowDown': next = active.nextElementSibling; break;
      case 'ArrowUp': next = active.previousElementSibling; break;
      case 'Home': next = list.firstElementChild; break;
      case 'End': next = list.lastElementChild; break;
      default: return;
    }
    event.preventDefault();
    event.stopPropagation();
    if (next?.classList.contains('claudian-nav-toc-item')) (next as HTMLButtonElement).focus();
  };

  constructor(
    private parentEl: HTMLElement,
    private messagesEl: HTMLElement,
    private onScrollIntent?: (intent: NavigationScrollIntent) => void,
    private readonly app?: Pick<App, 'keymap' | 'scope'>,
    private readonly revealAllMessages?: () => HTMLElement | null,
  ) {
    this.container = this.parentEl.createDiv({ cls: 'claudian-nav-sidebar' });

    // Create buttons
    this.topBtn = this.createButton('claudian-nav-btn-top', 'chevrons-up', t('chat.navigation.scrollToTop'));
    this.prevBtn = this.createButton('claudian-nav-btn-prev', 'chevron-up', t('chat.navigation.previousMessage'));
    this.tocBtn = this.createButton('claudian-nav-btn-toc', 'list-tree', t('chat.navigation.directory'));
    this.tocBtn.setAttribute('aria-expanded', 'false');
    this.nextBtn = this.createButton('claudian-nav-btn-next', 'chevron-down', t('chat.navigation.nextMessage'));
    this.bottomBtn = this.createButton('claudian-nav-btn-bottom', 'chevrons-down', t('chat.navigation.scrollToBottom'));

    this.setupEventListeners();
    this.applyVisibility();
  }

  private createButton(cls: string, icon: string, label: string): HTMLButtonElement {
    const btn = this.container.createEl('button', {
      cls: `claudian-nav-btn claudian-nav-btn--surface ${cls}`,
      attr: { type: 'button', 'aria-label': label },
    });
    setIcon(btn, icon);
    return btn;
  }

  private setupEventListeners(): void {
    this.parentEl.addEventListener('keydown', this.directoryKeyDown, true);
    // Scroll handling to toggle visibility and temporarily surface the capsule
    this.scrollHandler = () => {
      this.markScrollActivity();
      this.updateVisibility();
    };
    this.messagesEl.addEventListener('scroll', this.scrollHandler, { passive: true });

    // Button clicks
    this.topBtn.addEventListener('click', () => {
      this.onScrollIntent?.('away');
      this.revealAllMessages?.();
      this.scrollToPosition(0);
    });

    this.bottomBtn.addEventListener('click', () => {
      this.onScrollIntent?.('bottom');
      this.scrollToPosition(this.messagesEl.scrollHeight);
    });

    this.prevBtn.addEventListener('click', () => {
      const intent = this.scrollToMessage('prev');
      this.onScrollIntent?.(intent);
    });
    this.nextBtn.addEventListener('click', () => {
      const intent = this.scrollToMessage('next');
      this.onScrollIntent?.(intent);
    });
    this.tocBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      this.toggleDirectory();
    });

    this.outsideClickHandler = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      const containerContainsTarget = typeof this.container.contains === 'function'
        && this.container.contains(target);
      const popoverContainsTarget = typeof this.tocPopover?.contains === 'function'
        && this.tocPopover.contains(target);
      if (!containerContainsTarget && !popoverContainsTarget) {
        this.closeDirectory();
      }
    };
    this.parentEl.ownerDocument?.addEventListener?.('click', this.outsideClickHandler);

    const ownerWindow = this.messagesEl.ownerDocument.defaultView;
    const ObserveMutations = ownerWindow?.MutationObserver ?? window.MutationObserver;
    if (!ObserveMutations) return;

    const ObserveResize = ownerWindow?.ResizeObserver;
    if (ObserveResize) {
      this.contentResizeObserver = new ObserveResize(() => this.updateVisibility());
      this.contentResizeObserver.observe(this.messagesEl);
      for (const child of Array.from(this.messagesEl.children)) this.contentResizeObserver.observe(child);
    }

    const refreshDirectory = (mutations: MutationRecord[]): void => {
      if (this.shouldRefreshDirectory(mutations)) this.refreshOpenDirectory();
    };
    this.mutationObserver = new ObserveMutations((mutations) => {
      this.updateObservedMessageSizes(mutations);
      this.updateVisibility();
      refreshDirectory(mutations);
    });
    if (this.contentResizeObserver) {
      this.mutationObserver.observe(this.messagesEl, { childList: true });
      // Follow prompt titles without subscribing to the streaming reply subtree.
      this.titleObserver = new ObserveMutations(refreshDirectory);
      this.titleObserver.observe(this.messagesEl, {
        subtree: true,
        attributes: true,
        attributeFilter: ['data-toc-title'],
      });
    } else {
      this.mutationObserver.observe(this.messagesEl, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['data-toc-title'],
      });
    }
  }

  private updateObservedMessageSizes(mutations: MutationRecord[]): void {
    const observer = this.contentResizeObserver;
    if (!observer) return;
    for (const mutation of mutations) {
      for (const node of Array.from(mutation.removedNodes)) {
        if (node.nodeType === Node.ELEMENT_NODE && node.parentNode !== this.messagesEl) {
          observer.unobserve(node as Element);
        }
      }
      for (const node of Array.from(mutation.addedNodes)) {
        if (node.nodeType === Node.ELEMENT_NODE && node.parentNode === this.messagesEl) {
          observer.observe(node as Element);
        }
      }
    }
  }

  /**
   * Updates visibility of the sidebar based on scroll state.
   * Visible if content overflows.
   */
  updateVisibility(): void {
    if (this.pendingVisibilityFrame !== null) return;
    this.pendingVisibilityFrame = scheduleAnimationFrame(() => {
      this.pendingVisibilityFrame = null;
      this.applyVisibility();
    }, this.messagesEl.ownerDocument.defaultView ?? null);
  }

  private applyVisibility(): void {
    const { scrollHeight, clientHeight, scrollTop } = this.messagesEl;
    if (clientHeight <= 0) return;
    const below = scrollHeight - clientHeight - scrollTop;
    const previous = this.lastLayout;
    const unread = below > 1 && !!previous && (
      previous.unread || (scrollHeight > previous.height && below > previous.below + 1)
    );
    this.lastLayout = { height: scrollHeight, below, unread };
    this.bottomBtn.classList.toggle('claudian-nav-new-content', unread);
    this.container.classList.toggle('claudian-nav-sidebar--unread', unread);
    const isScrollable = unread || scrollHeight > clientHeight + 50;
    this.tocBtn.classList.remove('claudian-hidden');
    if (this.isVisible === isScrollable) return;
    this.isVisible = isScrollable;
    this.container.classList.toggle('visible', isScrollable);
  }

  private getDirectoryEntries(): Array<{ el: HTMLElement; title: string }> {
    return Array.from(this.messagesEl.querySelectorAll<HTMLElement>('.claudian-message-user, [data-role="user"]'))
      .map(el => ({
        el,
        title: this.getDirectoryTitle(el),
      }))
      .filter((entry): entry is { el: HTMLElement; title: string } => entry.title.length > 0);
  }

  private getDirectoryTitle(el: HTMLElement): string {
    const explicitTitle = (el.getAttribute('data-toc-title') ?? '').trim();
    if (explicitTitle) return explicitTitle;

    const contentEl = el.querySelector<HTMLElement>('.claudian-message-content');
    return formatConversationDirectoryTitle(contentEl?.textContent ?? el.textContent ?? '');
  }

  private shouldRefreshDirectory(mutations: MutationRecord[]): boolean {
    if (!this.tocPopover) return false;
    return mutations.some((mutation) => {
      if (mutation.type === 'attributes') {
        return mutation.attributeName === 'data-toc-title'
          && this.isDirectoryMessageElement(mutation.target);
      }
      if (mutation.type !== 'childList') return false;
      return Array.from(mutation.addedNodes).some(node => this.nodeContainsDirectoryMessage(node))
        || Array.from(mutation.removedNodes).some(node => this.nodeContainsDirectoryMessage(node));
    });
  }

  private nodeContainsDirectoryMessage(node: Node): boolean {
    if (this.isDirectoryMessageElement(node)) return true;
    const candidate = node as { querySelector?: (selector: string) => Element | null };
    return typeof candidate.querySelector === 'function'
      && candidate.querySelector('.claudian-message-user, [data-role="user"]') !== null;
  }

  private isDirectoryMessageElement(node: Node): boolean {
    const candidate = node as {
      matches?: (selector: string) => boolean;
      classList?: { contains?: (className: string) => boolean };
      getAttribute?: (name: string) => string | null;
    };
    if (typeof candidate.matches === 'function') {
      return candidate.matches('.claudian-message-user, [data-role="user"]');
    }
    return candidate.classList?.contains?.('claudian-message-user') === true
      || candidate.getAttribute?.('data-role') === 'user';
  }

  toggleDirectory(): void {
    if (this.tocPopover) {
      this.closeDirectory(true);
      return;
    }
    this.openDirectory();
  }

  private openDirectory(): void {
    this.revealAllMessages?.();
    const entries = this.getDirectoryEntries();
    this.closeDirectory();
    this.container.classList.add('claudian-nav-sidebar--toc-open');
    this.tocBtn.setAttribute('aria-expanded', 'true');
    this.tocPopover = this.parentEl.createDiv({ cls: 'claudian-nav-toc-popover' });
    if (this.app?.keymap) {
      const scope = new Scope(this.app.scope);
      scope.register([], 'Escape', (event) => {
        if (event.isComposing) return;
        this.directoryKeyDown(event);
        return false;
      });
      this.directoryScope = scope;
      this.app.keymap.pushScope(scope);
    }
    this.tocPopover.createDiv({ cls: 'claudian-nav-toc-title', text: t('chat.navigation.directory') });
    const listEl = this.tocPopover.createDiv({ cls: 'claudian-nav-toc-list' });

    this.updateDirectoryItems(listEl, entries);
    listEl.querySelector<HTMLButtonElement>('.claudian-nav-toc-item')?.focus?.({ preventScroll: true });
  }

  private updateDirectoryItems(
    list: HTMLElement,
    entries: Array<{ el: HTMLElement; title: string }>,
  ): void {
    const visible = new Set(entries.map(entry => entry.el));
    for (const [message, button] of this.directoryItems) {
      if (visible.has(message)) continue;
      button.remove();
      this.directoryItems.delete(message);
    }
    const empty = list.querySelector('.claudian-nav-toc-empty');
    if (!entries.length) {
      if (!empty) list.createDiv({ cls: 'claudian-nav-toc-empty', text: t('chat.navigation.emptyDirectory') });
      return;
    }
    empty?.remove();

    entries.forEach(({ el, title }, index) => {
      let button = this.directoryItems.get(el);
      if (!button) {
        button = list.createEl('button', { cls: 'claudian-nav-toc-item', attr: { type: 'button' } });
        button.addEventListener('click', () => {
          this.onScrollIntent?.('away');
          this.scrollToElement(el);
          this.closeDirectory(true);
        });
        this.directoryItems.set(el, button);
      }
      const label = `${index + 1}. ${title}`;
      if (button.textContent !== label) button.textContent = label;
      if (button.getAttribute('title') !== title) button.setAttribute('title', title);
      if (list.children[index] !== button) list.insertBefore(button, list.children[index]);
    });
  }

  private refreshOpenDirectory(): void {
    const list = this.tocPopover?.querySelector<HTMLElement>('.claudian-nav-toc-list');
    if (!list) return;
    const active = this.parentEl.ownerDocument.activeElement;
    const previous = Array.from(list.querySelectorAll<HTMLButtonElement>('.claudian-nav-toc-item'));
    const focusedIndex = previous.indexOf(active as HTMLButtonElement);
    const top = list.scrollTop;
    this.revealAllMessages?.();
    const entries = this.getDirectoryEntries();
    this.updateDirectoryItems(list, entries);
    if (focusedIndex >= 0 && active !== this.parentEl.ownerDocument.activeElement) {
      const target = list.contains(active) ? active as HTMLButtonElement
        : this.directoryItems.get(entries[Math.min(focusedIndex, entries.length - 1)]?.el) ?? this.tocBtn;
      target.focus({ preventScroll: true });
    }
    list.scrollTop = top;
  }

  private closeDirectory(restoreFocus = false): void {
    if (this.directoryScope) {
      this.app?.keymap.popScope(this.directoryScope);
      this.directoryScope = null;
    }
    this.tocPopover?.remove();
    this.tocPopover = null;
    this.directoryItems.clear();
    this.container.classList.remove('claudian-nav-sidebar--toc-open');
    this.tocBtn?.setAttribute('aria-expanded', 'false');
    if (restoreFocus) this.tocBtn.focus?.({ preventScroll: true });
  }

  jumpToMessage(message: HTMLElement): void {
    this.onScrollIntent?.('away');
    const top = message.getBoundingClientRect().top - this.messagesEl.getBoundingClientRect().top;
    this.scrollToPosition(Math.max(this.messagesEl.scrollTop + top - 10, 0));
    message.setAttribute('tabindex', '-1');
    message.focus({ preventScroll: true });
  }

  private scrollToElement(el: HTMLElement): void {
    this.scrollToPosition(Math.max(el.offsetTop - 10, 0));
  }

  private scrollToPosition(top: number): void {
    const viewportHeight = this.messagesEl.clientHeight;
    const distant = viewportHeight > 0 && Math.abs(top - this.messagesEl.scrollTop) > viewportHeight * 3;
    this.messagesEl.scrollTo({ top, behavior: distant ? 'instant' : 'smooth' });
  }

  /**
   * Scrolls to previous or next user message, skipping assistant messages.
   */
  private scrollToMessage(direction: 'prev' | 'next'): NavigationScrollIntent {
    const messages = Array.from(this.messagesEl.querySelectorAll<HTMLElement>('.claudian-message-user'));

    if (messages.length === 0) return 'away';

    const scrollTop = this.messagesEl.scrollTop;
    const threshold = 30;

    if (direction === 'prev') {
      // Find the last message strictly above the current scroll position
      for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i].offsetTop < scrollTop - threshold) {
          this.scrollToElement(messages[i]);
          return 'away';
        }
      }
      // Reveal a windowed prefix before falling back to the top.
      const first = this.revealAllMessages?.();
      if (first) {
        this.scrollToElement(first);
        return 'away';
      }
      // Already at or above the first message — scroll to top
      this.scrollToPosition(0);
      return 'away';
    } else {
      // Find the first message strictly below the current scroll position
      for (let i = 0; i < messages.length; i++) {
        if (messages[i].offsetTop > scrollTop + threshold) {
          this.scrollToElement(messages[i]);
          return 'away';
        }
      }
      // Already at or past the last message — scroll to bottom
      this.scrollToPosition(this.messagesEl.scrollHeight);
      return 'bottom';
    }
  }

  private markScrollActivity(): void {
    if (!this.isVisible) return;
    const view = this.messagesEl.ownerDocument.defaultView;
    const clear = view?.clearTimeout?.bind(view) ?? clearTimeout;
    const schedule = view?.setTimeout?.bind(view) ?? setTimeout;
    if (this.scrollIdleTimer !== null) {
      clear(this.scrollIdleTimer);
    } else {
      this.container.classList.add('claudian-nav-sidebar--active');
    }
    this.scrollIdleTimer = schedule(() => {
      this.scrollIdleTimer = null;
      this.container.classList.remove('claudian-nav-sidebar--active');
    }, 900);
  }

  destroy(): void {
    this.parentEl.removeEventListener('keydown', this.directoryKeyDown, true);
    if (this.scrollIdleTimer !== null) {
      const view = this.messagesEl.ownerDocument.defaultView;
      const clear = view?.clearTimeout?.bind(view) ?? clearTimeout;
      clear(this.scrollIdleTimer);
      this.scrollIdleTimer = null;
    }
    if (this.pendingVisibilityFrame !== null) {
      cancelScheduledAnimationFrame(this.pendingVisibilityFrame);
      this.pendingVisibilityFrame = null;
    }
    this.closeDirectory();
    if (this.outsideClickHandler) {
      this.parentEl.ownerDocument?.removeEventListener?.('click', this.outsideClickHandler);
      this.outsideClickHandler = null;
    }
    this.mutationObserver?.disconnect();
    this.mutationObserver = null;
    this.titleObserver?.disconnect();
    this.titleObserver = null;
    this.contentResizeObserver?.disconnect();
    this.contentResizeObserver = null;
    this.messagesEl.removeEventListener('scroll', this.scrollHandler);
    this.container.remove();
  }
}
