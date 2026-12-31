import { Scope } from 'obsidian';
import { createRef } from 'preact';

import { t } from '@/i18n/i18n';
import { createPreactRoot, type PreactRoot } from '@/shared/ui/PreactRoot';

import { ZenHistoryResize } from './ZenHistoryResize';
import type { ZenModeControllerOptions, ZenModeSource } from './ZenModeController';
import { ZenModePanelView } from './ZenModePanelView';
import { ZenNewChatDrag } from './ZenNewChatDrag';
import { ZenPanelDock } from './ZenPanelDock';

let sequence = 0;

function hasEditorDraft(editor?: HTMLElement): boolean {
  if (!editor) return false;
  if ('value' in editor && typeof (editor as HTMLTextAreaElement).value === 'string') {
    return (editor as HTMLTextAreaElement).value.trim().length > 0;
  }
  return (editor.textContent ?? '').trim().length > 0;
}

/** Hosts the existing chat presentation; the source retains all runtime and editor state. */
export class ZenModePanel {
  readonly root: HTMLElement;
  private readonly view: PreactRoot;
  private readonly disclosure = createRef<HTMLButtonElement>();
  private readonly resizer = createRef<HTMLButtonElement>();
  private readonly grip = createRef<HTMLButtonElement>();
  private readonly minimizeButton = createRef<HTMLButtonElement>();
  private readonly historyId: string;
  private readonly surfaceId: string;
  private readonly regionLabelId: string;
  private readonly observer: MutationObserver;
  private readonly keyScope: Scope;
  private toolsOpen = false;
  private editor?: HTMLElement;
  private attention = false;
  private readonly onEditorInput = (): void => {
    this.updateRestingState();
  };
  private readonly resize: ZenHistoryResize;
  private readonly dock: ZenPanelDock;
  private readonly newChatDrag: ZenNewChatDrag;
  private pushedScope = false;
  private expanded = false;
  private minimized = false;
  private destroyed = false;
  private lastHeader = '';
  private scrollPositions = new Map<HTMLElement, number>();

  constructor(
    host: HTMLElement,
    private readonly source: ZenModeSource,
    private readonly options: ZenModeControllerOptions,
    private readonly history: { expanded: boolean; onChange(expanded: boolean): void },
  ) {
    this.root = host.createDiv();
    this.root.className = 'claudian-zen';
    this.root.setAttribute('role', 'region');
    const historyEl = source.surface.querySelector<HTMLElement>('.claudian-tab-content-container') ?? source.surface;
    const id = ++sequence;
    this.regionLabelId = `claudian-zen-region-label-${id}`;
    this.root.setAttribute('aria-labelledby', this.regionLabelId);
    historyEl.id ||= `claudian-zen-history-${id}`;
    source.conversationPicker.element.id ||= `claudian-zen-picker-${id}`;
    this.historyId = historyEl.id;
    this.surfaceId = `claudian-zen-slot-${id}`;
    this.captureScroll();
    this.view = createPreactRoot(this.root);
    this.render();
    source.surface.classList.add('claudian-zen-surface');
    this.keyScope = new Scope(source.scope ?? options.app.scope);
    this.root.addEventListener('focusin', this.onFocusIn);
    this.root.ownerDocument.addEventListener('pointerdown', this.onOutsideInteraction, true);
    this.root.ownerDocument.addEventListener('focusin', this.onOutsideInteraction, true);
    this.root.ownerDocument.defaultView?.addEventListener('blur', this.onWindowBlur);
    this.root.addEventListener('focusout', this.onFocusOut);
    this.observer = new MutationObserver((records) => {
      if (this.editor && records.every(record => this.editor!.contains(record.target))) return;
      this.scheduleRefresh();
    });
    this.observer.observe(source.surface, { childList: true, characterData: true, subtree: true });
    this.observer.observe(source.conversationPicker.element, { attributes: true, attributeFilter: ['class'] });
    this.dock = new ZenPanelDock(host, this.root, this.grip.current!, options.getPosition(),
      position => options.savePosition(position), () => source.getComposer?.()?.toolbar);
    this.resize = new ZenHistoryResize(host, this.root, this.resizer.current!,
      historyEl, options.getHeight(), height => options.saveHeight(height), () => this.dock.refresh());
    this.newChatDrag = new ZenNewChatDrag(
      {
        rootEl: this.root,
        lineEl: this.disclosure.current!,
        getPreviewText: () => this.disclosure.current?.querySelector('.claudian-zen-preview')?.textContent
          ?? this.source.getPreview().text
          ?? this.source.getPreview().title
          ?? '',
        getComposerFrame: () => this.source.surface.querySelector<HTMLElement>('.claudian-input-footer'),
      },
      {
        keymap: options.app.keymap ?? null,
        parentScope: this.keyScope,
        canDrag: () => {
          if (this.minimized || this.expanded || typeof this.source.startNewConversation !== 'function') return false;
          const preview = this.source.getPreview();
          return preview.hasMessages && !preview.requiresAction;
        },
        onDrop: () => this.source.startNewConversation?.(),
      },
    );
    // Obsidian handles scoped shortcuts before the DOM listener. Preserve the parent's Stop shortcut otherwise.
    this.keyScope.register([], 'Escape', event => {
      if (!event.isComposing && (this.newChatDrag.cancel() || this.resize.cancel())) return false;
    });
    this.setExpanded(history.expanded);
    this.refresh();
  }

  private refreshFrame: number | null = null;

  private scheduleRefresh(): void {
    if (this.destroyed || this.refreshFrame !== null) return;
    const win = this.root.ownerDocument.defaultView;
    if (typeof win?.requestAnimationFrame !== 'function') {
      this.refresh();
      return;
    }
    this.refreshFrame = win.requestAnimationFrame(() => {
      this.refreshFrame = null;
      this.refresh();
    });
  }

  refresh(): void {
    if (this.destroyed) return;
    const activity = this.source.getPreview();
    const hasHistory = activity.hasMessages || activity.requiresAction;
    this.root.classList.toggle('has-history', hasHistory);
    // Uncover a new prompt once. The user may still choose another conversation afterwards.
    if (activity.requiresAction && !this.attention) {
      this.source.conversationPicker.close();
    }
    this.attention = activity.requiresAction;
    if (activity.requiresAction && !this.minimized && !this.expanded) this.setExpanded(true);
    else this.render(activity);
  }

  toggleHistory(checking = false): boolean {
    const activity = this.source.getPreview();
    if (this.minimized || !activity.hasMessages || activity.requiresAction) return false;
    if (!checking) this.setExpanded(!this.expanded);
    return true;
  }

  expandHistory(): void {
    if (this.destroyed || this.minimized || this.expanded) return;
    this.setExpanded(true);
  }

  private setExpanded(expanded: boolean): void {
    this.newChatDrag?.cancel();
    if (!expanded && this.expanded) {
      this.resize.cancel();
      this.captureScroll();
      const historyEl = this.source.surface.querySelector('.claudian-tab-content-container');
      if (historyEl?.contains(this.root.ownerDocument.activeElement)) this.disclosure.current?.focus({ preventScroll: true });
    }
    this.expanded = expanded;
    this.history.onChange(expanded);
    this.root.classList.toggle('is-expanded', expanded);
    this.render();
    if (expanded && !this.minimized) this.restoreScroll();
    this.dock?.refresh();
  }

  private render(cachedActivity?: ReturnType<ZenModeSource['getPreview']>): void {
    const activity = cachedActivity ?? this.source.getPreview();
    const backgroundTasks = !activity.working && !activity.requiresAction
      ? this.source.backgroundTasks?.getDisclosure() ?? null
      : null;
    // Streaming replaces transcript nodes frequently. The retained surface renders independently.
    const pickerOpen = this.source.conversationPicker.element.classList.contains('visible');
    const composer = this.source.getComposer?.();
    if (composer?.editor !== this.editor) {
      this.editor?.removeEventListener('input', this.onEditorInput);
      this.editor = composer?.editor;
      this.editor?.addEventListener('input', this.onEditorInput);
      this.toolsOpen = false;
      this.lastHeader = '';
    }
    if (activity.requiresAction || this.minimized) this.toolsOpen = false;
    this.root.classList.toggle('is-working', activity.working);
    this.updateRestingState(activity);
    const canStartNewConversation = typeof this.source.startNewConversation === 'function';
    const header = JSON.stringify([
      composer?.attached, this.toolsOpen, activity, backgroundTasks, pickerOpen,
      this.minimized, this.expanded, canStartNewConversation,
      t('chat.zen.switchConversation'),
    ]);
    if (header === this.lastHeader) return;
    this.lastHeader = header;
    this.view.render(
      <ZenModePanelView
        activity={activity}
        composer={composer}
        toolsOpen={this.toolsOpen}
        onToggleTools={this.onToggleTools}
        backgroundTasks={backgroundTasks}
        expanded={this.expanded}
        minimized={this.minimized}
        historyId={this.historyId}
        regionLabelId={this.regionLabelId}
        conversationPickerId={this.source.conversationPicker.element.id}
        conversationPickerOpen={pickerOpen}
        surface={this.source.surface}
        surfaceId={this.surfaceId}
        disclosureRef={this.disclosure}
        resizerRef={this.resizer}
        gripRef={this.grip}
        minimizeRef={this.minimizeButton}
        onToggleHistory={this.onToggleHistory}
        onToggleConversationPicker={this.onToggleConversationPicker}
        onToggleMinimized={this.onToggleMinimized}
        onNewConversation={canStartNewConversation ? this.onNewConversation : undefined}
      />
    );
  }

  private onToggleHistory = (): void => { this.toggleHistory(); };

  private onNewConversation = (): void => { this.source.startNewConversation?.(); };

  private onOutsideInteraction = (event: Event): void => {
    if (event.target instanceof Element) this.dismissOutside(event.target);
  };

  private onWindowBlur = (): void => {
    // Embedded documents receive the press themselves. Ignore ordinary window switches.
    const active = this.root.ownerDocument.activeElement;
    if (active?.matches('iframe, webview')) this.dismissOutside(active);
  };

  private dismissOutside(target: Element): void {
    const picker = this.source.conversationPicker;
    if (picker.element.contains(target)) return;
    if (target.closest('.menu, .modal-container, .suggestion-container, body > .lightbox, .claudian-image-modal-overlay')) return;
    const inside = this.root.contains(target);
    if (inside && target.closest('.claudian-zen-conversation-picker')) return;
    if (picker.element.classList.contains('visible')) picker.close();
    if (!inside && this.toolsOpen) this.onToggleTools();
    if (!inside && !this.minimized && this.expanded && !this.source.getPreview().requiresAction) {
      this.setExpanded(false);
    }
  }

  private onToggleTools = (): void => {
    this.toolsOpen = !this.toolsOpen;
    this.render();
  };

  private onToggleConversationPicker = (trigger: HTMLButtonElement): void => {
    this.source.conversationPicker.toggle(trigger);
    this.refresh();
  };

  private onToggleMinimized = (): void => {
    if (!this.minimized) {
      this.newChatDrag.cancel();
      this.resize.cancel();
      this.source.conversationPicker.close();
      if (this.expanded) this.captureScroll();
    }
    this.minimized = !this.minimized;
    this.root.classList.toggle('is-minimized', this.minimized);
    this.refresh();
    this.dock.setMinimized(this.minimized);
    if (this.minimized) {
      this.minimizeButton.current?.focus({ preventScroll: true });
    } else {
      if (this.expanded) this.restoreScroll();
      this.source.focusInput();
    }
  };

  private captureScroll(): void {
    for (const element of this.source.surface.querySelectorAll<HTMLElement>('.claudian-messages')) {
      this.scrollPositions.set(element, element.scrollTop);
    }
  }

  private restoreScroll(): void {
    for (const [element, top] of this.scrollPositions) element.scrollTop = top;
  }

  private updateRestingState(
    activity?: ReturnType<ZenModeSource['getPreview']>,
    nextFocus?: EventTarget | null,
  ): void {
    const current = activity ?? this.source.getPreview();
    const activeEl = nextFocus !== undefined
      ? (nextFocus instanceof Node ? nextFocus : null)
      : this.root.ownerDocument.activeElement;
    const focusedInside = Boolean(
      activeEl
      && this.root.contains(activeEl)
      && activeEl !== this.grip.current,
    );
    const openMenu = Boolean(this.source.surface.querySelector('.claudian-input-footer.has-open-menu'));
    const pickerOpen = this.source.conversationPicker.element.classList.contains('visible');
    const resting = !this.expanded
      && !this.minimized
      && !current.requiresAction
      && !this.toolsOpen
      && !pickerOpen
      && !openMenu
      && !focusedInside
      && !hasEditorDraft(this.editor);
    this.root.classList.toggle('is-resting', resting);
  }

  private onFocusIn = (event: FocusEvent): void => {
    this.updateRestingState(undefined, event.target);
    if (this.pushedScope) return;
    this.options.app.keymap?.pushScope(this.keyScope);
    this.pushedScope = true;
  };

  private onFocusOut = (event: FocusEvent): void => {
    this.updateRestingState(undefined, event.relatedTarget);
    if (event.relatedTarget && this.root.contains(event.relatedTarget as Node)) return;
    this.popScope();
  };

  private popScope(): void {
    if (!this.pushedScope) return;
    this.options.app.keymap?.popScope(this.keyScope);
    this.pushedScope = false;
  }

  destroy(origin: Comment): void {
    if (this.destroyed) return;
    this.source.conversationPicker.close();
    if (this.expanded && !this.minimized) this.captureScroll();
    origin.replaceWith(this.source.surface);
    this.destroyed = true;
    if (this.refreshFrame !== null) {
      this.root.ownerDocument.defaultView?.cancelAnimationFrame?.(this.refreshFrame);
      this.refreshFrame = null;
    }
    this.observer.disconnect();
    this.editor?.removeEventListener('input', this.onEditorInput);
    this.newChatDrag.destroy();
    this.resize.destroy();
    this.dock.destroy();
    this.view.unmount();
    this.popScope();
    this.root.ownerDocument.removeEventListener('pointerdown', this.onOutsideInteraction, true);
    this.root.ownerDocument.removeEventListener('focusin', this.onOutsideInteraction, true);
    this.root.ownerDocument.defaultView?.removeEventListener('blur', this.onWindowBlur);
    this.root.removeEventListener('focusin', this.onFocusIn);
    this.root.removeEventListener('focusout', this.onFocusOut);
    this.source.surface.classList.remove('claudian-zen-surface');
    this.restoreScroll();
    this.root.remove();
  }
}
