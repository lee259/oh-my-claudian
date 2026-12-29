import { type App, Scope, setIcon } from 'obsidian';

import { t } from '@/i18n/i18n';

import {
  cancelScheduledAnimationFrame,
  scheduleAnimationFrame,
  type ScheduledAnimationFrame,
} from '../../../utils/animationFrame';
import { formatDurationMmSs } from '../../../utils/date';
import { VisibilityGatedPoller } from '../controllers/VisibilityGatedPoller';
import { formatConversationDirectoryTitle } from '../utils/conversationDirectoryTitle';

export type NavigationScrollIntent = 'away' | 'bottom';

export interface NavigationLiveStatus {
  readonly working: boolean;
  readonly requiresAction: boolean;
  readonly startedAt?: number | null;
}

const SHOW_JUMP_THRESHOLD_PX = 48;

/**
 * Floating bottom-centered jump-to-bottom + live runtime status pill,
 * plus conversation directory popover (triggered from the header) and message jump helpers.
 */
export class NavigationSidebar {
  private container: HTMLElement;
  private bottomBtn: HTMLButtonElement;
  private statusDotEl: HTMLSpanElement;
  private statusLabelEl: HTMLSpanElement;
  private tocPopover: HTMLElement | null = null;
  private readonly directoryItems = new Map<HTMLElement, HTMLButtonElement>();
  private scrollHandler: () => void = () => {};
  private outsideClickHandler: ((event: MouseEvent) => void) | null = null;
  private mutationObserver: MutationObserver | null = null;
  private titleObserver: MutationObserver | null = null;
  private contentResizeObserver: ResizeObserver | null = null;
  private pendingVisibilityFrame: ScheduledAnimationFrame | null = null;
  private lastLayout?: { height: number; below: number; unread: boolean };
  private liveStatus: 'idle' | 'working' | 'attention' = 'idle';
  private liveStartedAt: number | null = null;
  private liveStatusPoller: VisibilityGatedPoller | null = null;
  private isVisible: boolean | null = null;
  private directoryScope: Scope | null = null;
  private readonly directoryKeyDown = (event: KeyboardEvent): void => {
    if (!this.tocPopover || event.isComposing) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      this.closeDirectory();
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
    this.container = this.parentEl.createDiv({
      cls: 'claudian-nav-sidebar',
      attr: { 'data-live-status': 'idle' },
    });

    this.bottomBtn = this.container.createEl('button', {
      cls: 'claudian-nav-jump-btn claudian-nav-btn-bottom',
      attr: { type: 'button', 'aria-label': t('chat.navigation.scrollToBottom') },
    });
    this.statusDotEl = this.bottomBtn.createSpan({
      cls: 'claudian-nav-jump-dot',
      attr: { 'aria-hidden': 'true' },
    });
    this.statusDotEl.hidden = true;
    this.statusLabelEl = this.bottomBtn.createSpan({
      cls: 'claudian-nav-jump-label',
    });
    this.statusLabelEl.hidden = true;
    const iconEl = this.bottomBtn.createSpan({
      cls: 'claudian-nav-jump-icon',
      attr: { 'aria-hidden': 'true' },
    });
    setIcon(iconEl, 'arrow-down');

    this.setupEventListeners();
    this.applyVisibility();
  }

  private setupEventListeners(): void {
    this.parentEl.addEventListener('keydown', this.directoryKeyDown, true);
    this.scrollHandler = () => {
      this.updateVisibility();
    };
    this.messagesEl.addEventListener('scroll', this.scrollHandler, { passive: true });

    this.bottomBtn.addEventListener('click', () => {
      this.onScrollIntent?.('bottom');
      this.scrollToPosition(this.messagesEl.scrollHeight);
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

  /** Updates live turn status shown on the floating pill when scrolled away from bottom. */
  setLiveStatus(status: NavigationLiveStatus): void {
    const next: 'idle' | 'working' | 'attention' = status.requiresAction
      ? 'attention'
      : status.working
        ? 'working'
        : 'idle';
    const nextStartedAt = next === 'working' && typeof status.startedAt === 'number' ? status.startedAt : null;
    if (this.liveStatus === next && this.liveStartedAt === nextStartedAt) return;
    this.liveStatus = next;
    this.liveStartedAt = nextStartedAt;
    this.container.setAttribute('data-live-status', next);
    this.statusDotEl.hidden = next === 'idle';
    this.statusLabelEl.hidden = next === 'idle';
    this.renderLiveLabel();
    this.syncLiveStatusPoller();
    this.updateVisibility();
  }

  private renderLiveLabel(): void {
    const baseText = this.liveStatus === 'attention'
      ? t('chat.zen.actionRequired')
      : this.liveStatus === 'working'
        ? t('chat.zen.working')
        : '';
    let labelText = baseText;
    if (this.liveStatus === 'working' && this.liveStartedAt !== null) {
      const seconds = Math.max(0, Math.floor((performance.now() - this.liveStartedAt) / 1000));
      if (seconds >= 1) labelText = `${baseText} · ${formatDurationMmSs(seconds)}`;
    }
    this.statusLabelEl.textContent = labelText;
    const scrollLabel = t('chat.navigation.scrollToBottom');
    this.bottomBtn.setAttribute('aria-label', labelText ? `${labelText} · ${scrollLabel}` : scrollLabel);
  }

  private syncLiveStatusPoller(): void {
    const shouldPoll = this.liveStatus === 'working' && this.liveStartedAt !== null && this.isVisible === true;
    if (!shouldPoll) {
      this.liveStatusPoller?.stop();
      this.liveStatusPoller = null;
      return;
    }
    this.renderLiveLabel();
    if (this.liveStatusPoller) return;
    this.liveStatusPoller = new VisibilityGatedPoller({
      ownerDocument: this.messagesEl.ownerDocument,
      ownerWindow: this.messagesEl.ownerDocument.defaultView ?? window,
      intervalMs: 1000,
      poll: () => this.renderLiveLabel(),
    });
    this.liveStatusPoller.start();
  }

  /**
   * Updates visibility of the floating jump pill based on scroll position.
   * Shown only when scrolled up away from the bottom.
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
    const shouldShow = unread || below > SHOW_JUMP_THRESHOLD_PX;
    if (this.isVisible === shouldShow) return;
    this.isVisible = shouldShow;
    this.container.classList.toggle('visible', shouldShow);
    this.syncLiveStatusPoller();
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
      this.closeDirectory();
      return;
    }
    this.openDirectory();
  }

  private openDirectory(): void {
    this.revealAllMessages?.();
    const entries = this.getDirectoryEntries();
    this.closeDirectory();
    this.container.classList.add('claudian-nav-sidebar--toc-open');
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
    const headerEl = this.tocPopover.createDiv({ cls: 'claudian-nav-toc-header' });
    headerEl.createSpan({ cls: 'claudian-nav-toc-title', text: t('chat.navigation.directory') });
    headerEl.createSpan({ cls: 'claudian-nav-toc-count' });
    const listEl = this.tocPopover.createDiv({ cls: 'claudian-nav-toc-list' });

    this.updateDirectoryItems(listEl, entries);
    const activeItem = listEl.querySelector<HTMLButtonElement>('.claudian-nav-toc-item.is-active');
    const focusTarget = activeItem ?? listEl.querySelector<HTMLButtonElement>('.claudian-nav-toc-item');
    activeItem?.scrollIntoView?.({ block: 'nearest' });
    focusTarget?.focus?.({ preventScroll: true });
  }

  private findActiveDirectoryMessage(entries: ReadonlyArray<{ el: HTMLElement; title: string }>): HTMLElement | null {
    if (!entries.length) return null;
    const containerRect = this.messagesEl.getBoundingClientRect();
    const threshold = containerRect.top + 32;
    let active: HTMLElement | null = null;
    for (const { el } of entries) {
      const rect = el.getBoundingClientRect();
      if (rect.height === 0 && rect.top === 0) continue;
      if (rect.top <= threshold) {
        active = el;
      } else if (!active) {
        active = el;
        break;
      } else {
        break;
      }
    }
    return active;
  }

  private updateDirectoryItems(
    list: HTMLElement,
    entries: Array<{ el: HTMLElement; title: string }>,
  ): void {
    const countEl = this.tocPopover?.querySelector<HTMLElement>('.claudian-nav-toc-count');
    if (countEl) {
      countEl.textContent = entries.length > 0 ? String(entries.length) : '';
      countEl.hidden = entries.length === 0;
    }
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

    const activeMessage = this.findActiveDirectoryMessage(entries);
    entries.forEach(({ el, title }, index) => {
      let button = this.directoryItems.get(el);
      if (!button) {
        button = list.createEl('button', { cls: 'claudian-nav-toc-item', attr: { type: 'button' } });
        button.createSpan({ cls: 'claudian-nav-toc-index' });
        button.createSpan({ cls: 'claudian-nav-toc-text' });
        button.addEventListener('click', () => {
          this.onScrollIntent?.('away');
          this.scrollToElement(el);
          this.closeDirectory();
        });
        this.directoryItems.set(el, button);
      }
      const indexText = `${index + 1}. `;
      const indexEl = button.querySelector<HTMLElement>('.claudian-nav-toc-index');
      const textEl = button.querySelector<HTMLElement>('.claudian-nav-toc-text');
      if (indexEl && indexEl.textContent !== indexText) indexEl.textContent = indexText;
      if (textEl && textEl.textContent !== title) textEl.textContent = title;
      const isActive = el === activeMessage;
      button.classList.toggle('is-active', isActive);
      if (isActive) button.setAttribute('aria-current', 'location');
      else button.removeAttribute('aria-current');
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
        : this.directoryItems.get(entries[Math.min(focusedIndex, entries.length - 1)]?.el);
      target?.focus({ preventScroll: true });
    }
    list.scrollTop = top;
  }

  private closeDirectory(): void {
    if (this.directoryScope) {
      this.app?.keymap.popScope(this.directoryScope);
      this.directoryScope = null;
    }
    this.tocPopover?.remove();
    this.tocPopover = null;
    this.directoryItems.clear();
    this.container.classList.remove('claudian-nav-sidebar--toc-open');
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

  destroy(): void {
    this.parentEl.removeEventListener('keydown', this.directoryKeyDown, true);
    this.liveStatusPoller?.stop();
    this.liveStatusPoller = null;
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
