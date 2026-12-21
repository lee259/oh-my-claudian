import type { App, EventRef, ItemView } from 'obsidian';

import { t } from '@/i18n/i18n';

import type { BrowserSelectionContext } from '../../../utils/browser';
import type { ComposerContextTray } from '../ui/ComposerContextTray';
import { VisibilityGatedPoller } from './VisibilityGatedPoller';

const BROWSER_SELECTION_POLL_INTERVAL = 250;

type BrowserLikeWebview = HTMLElement & {
  executeJavaScript?: (code: string, userGesture?: boolean) => Promise<unknown>;
  getURL?: () => string;
};

type BrowserView = {
  view: ItemView;
  viewType: string;
  containerEl: HTMLElement;
  readsHostDocument: boolean;
};

type BrowserSelection = { text: string; url?: string };

export class BrowserSelectionController {
  private app: App;
  private contextTray: ComposerContextTray;
  private inputEl: HTMLElement;
  private onVisibilityChange: (() => void) | null;
  private onUserSelectionChanged: (() => void) | null;
  private storedSelection: BrowserSelectionContext | null = null;
  private readonly poller: VisibilityGatedPoller;
  private pendingRead: symbol | null = null;
  private started = false;
  private workspaceEventRefs: EventRef[] = [];

  constructor(
    app: App,
    contextTray: ComposerContextTray,
    inputEl: HTMLElement,
    onVisibilityChange?: () => void,
    onUserSelectionChanged?: () => void,
  ) {
    this.app = app;
    this.contextTray = contextTray;
    this.inputEl = inputEl;
    this.onVisibilityChange = onVisibilityChange ?? null;
    this.onUserSelectionChanged = onUserSelectionChanged ?? null;
    this.poller = new VisibilityGatedPoller({
      ownerDocument: inputEl.ownerDocument,
      ownerWindow: inputEl.ownerDocument.defaultView ?? window,
      intervalMs: BROWSER_SELECTION_POLL_INTERVAL,
      poll: () => {
        void this.poll();
      },
    });
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.registerWorkspaceEvents();
    this.syncActiveViewPolling();
  }

  stop(): void {
    this.started = false;
    this.releaseWorkspaceEvents();
    this.poller.stop();
    this.clear();
  }

  private registerWorkspaceEvents(): void {
    if (this.workspaceEventRefs.length > 0) return;
    const workspace = this.app.workspace as typeof this.app.workspace & {
      on?: (event: 'active-leaf-change' | 'layout-change', callback: () => void) => EventRef;
    };
    if (!workspace.on) return;
    this.workspaceEventRefs = [
      workspace.on('active-leaf-change', () => this.syncActiveViewPolling()),
      workspace.on('layout-change', () => this.syncActiveViewPolling()),
    ];
  }

  private releaseWorkspaceEvents(): void {
    const workspace = this.app.workspace as typeof this.app.workspace & {
      offref?: (ref: EventRef) => void;
    };
    if (workspace.offref) {
      for (const ref of this.workspaceEventRefs) workspace.offref(ref);
    }
    this.workspaceEventRefs = [];
  }

  private syncActiveViewPolling(): void {
    if (!this.started) return;
    if (this.getActiveBrowserView()) {
      this.poller.start();
      return;
    }
    this.poller.stop();
    this.clearWhenInputIsNotFocused();
  }

  private async poll(): Promise<void> {
    if (this.pendingRead || !this.started) return;
    const read = Symbol();
    this.pendingRead = read;
    try {
      const browserView = this.getActiveBrowserView();
      if (!browserView) {
        this.clearWhenInputIsNotFocused();
        return;
      }

      const url = this.extractViewUrl(browserView.view, browserView.containerEl);
      const selection = await this.extractSelectedText(browserView);
      if (this.pendingRead !== read || !this.isCurrentSource(browserView, url)) return;
      if (selection) {
        const nextContext = this.buildContext(browserView, selection);
        if (!this.isSameSelection(nextContext, this.storedSelection)) {
          this.storedSelection = nextContext;
          this.updateIndicator();
          this.onUserSelectionChanged?.();
        }
      } else {
        this.clearWhenInputIsNotFocused();
      }
    } catch {
      // Ignore transient polling errors to keep selection tracking resilient.
    } finally {
      if (this.pendingRead === read) this.pendingRead = null;
    }
  }

  private isCurrentSource(source: BrowserView, url: string | undefined): boolean {
    const { view, containerEl, viewType } = source;
    if (view.containerEl !== containerEl || this.extractViewUrl(view, containerEl) !== url) return false;
    const current = this.app.workspace.getMostRecentLeaf?.()?.view as ItemView | undefined;
    if (current === view) return true;
    // The user may have focused this composer while the browser was replying.
    return this.inputEl.contains(this.inputEl.ownerDocument.activeElement)
      && !!current?.containerEl?.contains(this.inputEl)
      && this.app.workspace.getLeavesOfType(viewType).some(leaf => leaf.view === view);
  }

  private getActiveBrowserView(): BrowserView | null {
    const activeLeaf = this.app.workspace.getMostRecentLeaf?.();
    const activeView = activeLeaf?.view as ItemView | undefined;
    const containerEl = activeView?.containerEl;
    if (!activeView || !containerEl) return null;

    const viewType = activeView.getViewType?.() ?? '';
    const normalized = viewType.toLowerCase();
    const readsHostDocument = normalized.includes('surfing')
      || normalized.includes('browser')
      || normalized.includes('webview');
    if (!readsHostDocument && !containerEl.querySelector('iframe, webview')) return null;

    return { view: activeView, viewType, containerEl, readsHostDocument };
  }

  private async extractSelectedText(browserView: BrowserView): Promise<BrowserSelection | null> {
    const { containerEl, readsHostDocument, view } = browserView;
    if (readsHostDocument) {
      const selection = this.extractSelectionFromDocument(containerEl.ownerDocument, containerEl);
      if (selection) return { text: selection, url: this.extractViewUrl(view, containerEl) };
    }

    const frameSelection = this.extractSelectionFromIframes(containerEl);
    if (frameSelection) return frameSelection;

    return await this.extractSelectionFromWebviews(containerEl);
  }

  private extractSelectionFromDocument(doc: Document, scopeEl: HTMLElement): string | null {
    const selection = doc.getSelection();
    const selectedText = selection?.toString().trim();
    if (selectedText) {
      const anchorNode = selection?.anchorNode;
      const focusNode = selection?.focusNode;
      if ((anchorNode && scopeEl.contains(anchorNode)) || (focusNode && scopeEl.contains(focusNode))) {
        return selectedText;
      }
    }

    return this.extractSelectionFromActiveInput(doc, scopeEl);
  }

  private extractSelectionFromActiveInput(doc: Document, scopeEl: HTMLElement): string | null {
    const activeEl = doc.activeElement;
    if (!activeEl || !scopeEl.contains(activeEl)) return null;

    if (activeEl.instanceOf(HTMLTextAreaElement) || activeEl.instanceOf(HTMLInputElement)) {
      const { value, selectionStart, selectionEnd } = activeEl;
      if (typeof selectionStart !== 'number' || typeof selectionEnd !== 'number' || selectionStart === selectionEnd) return null;
      return value.slice(selectionStart, selectionEnd).trim() || null;
    }

    return null;
  }

  private extractSelectionFromIframes(containerEl: HTMLElement): BrowserSelection | null {
    const iframes = Array.from(containerEl.querySelectorAll('iframe'));
    for (const iframe of iframes) {
      try {
        const frameDoc = iframe.contentDocument ?? iframe.contentWindow?.document;
        if (!frameDoc || !frameDoc.body) continue;

        const frameSelection = this.extractSelectionFromDocument(frameDoc, frameDoc.body);
        if (frameSelection) return { text: frameSelection, url: frameDoc.URL || iframe.src };
      } catch {
        // Ignore inaccessible iframe contexts (cross-origin restrictions).
      }
    }
    return null;
  }

  private async extractSelectionFromWebviews(containerEl: HTMLElement): Promise<BrowserSelection | null> {
    const webviews = Array.from(containerEl.querySelectorAll<BrowserLikeWebview>('webview'));
    for (const webview of webviews) {
      if (typeof webview.executeJavaScript !== 'function') continue;
      try {
        const readUrl = () => webview.getURL?.().trim() || webview.getAttribute('src')?.trim() || undefined;
        const url = readUrl();
        const result = await webview.executeJavaScript(
          'window.getSelection ? window.getSelection().toString() : ""',
          true
        );
        if (!containerEl.contains(webview) || readUrl() !== url) continue;
        if (typeof result === 'string' && result.trim()) {
          return {
            text: result.trim(),
            url,
          };
        }
      } catch {
        // Ignore inaccessible webview contexts.
      }
    }
    return null;
  }

  private buildContext({ view, viewType }: BrowserView, selection: BrowserSelection): BrowserSelectionContext {
    const title = this.extractViewTitle(view);
    const { text: selectedText, url } = selection;
    const source = url ? `browser:${url}` : `browser:${viewType || 'unknown'}`;

    return {
      source,
      selectedText,
      title,
      url,
    };
  }

  private extractViewTitle(view: ItemView): string | undefined {
    const displayText = view.getDisplayText?.();
    if (displayText?.trim()) return displayText.trim();

    const title = (view as unknown as { title?: unknown }).title;
    return typeof title === 'string' && title.trim() ? title.trim() : undefined;
  }

  private extractViewUrl(view: ItemView, containerEl: HTMLElement): string | undefined {
    const rawView = view as unknown as Record<string, unknown>;
    const directCandidates = [
      rawView.url,
      rawView.currentUrl,
      rawView.currentURL,
      rawView.src,
    ];

    for (const candidate of directCandidates) {
      if (typeof candidate === 'string' && candidate.trim()) {
        return candidate.trim();
      }
    }

    const embeddableEl = containerEl.querySelector<HTMLElement>('iframe[src], webview[src]');
    const embeddedSrc = embeddableEl?.getAttribute('src');
    if (embeddedSrc?.trim()) {
      return embeddedSrc.trim();
    }

    return undefined;
  }

  private isSameSelection(
    left: BrowserSelectionContext | null,
    right: BrowserSelectionContext | null
  ): boolean {
    if (!left || !right) return false;
    return left.source === right.source
      && left.selectedText === right.selectedText
      && left.title === right.title
      && left.url === right.url;
  }

  private clearWhenInputIsNotFocused(): void {
    if (this.inputEl.contains(this.inputEl.ownerDocument.activeElement)) return;
    if (this.storedSelection) {
      this.storedSelection = null;
      this.updateIndicator();
      this.onUserSelectionChanged?.();
    }
  }

  private updateIndicator(): void {
    if (this.storedSelection) {
      const { selectedText, title, url } = this.storedSelection;
      const page = url && URL.canParse(url) ? new URL(url) : null;
      const web = page && ['http:', 'https:'].includes(page.protocol) ? page : null;
      const label = [web?.host, title].filter(Boolean).join(' · ') || t('chat.composer.browserSelection');
      const address = web ? web.origin + web.pathname : undefined;
      const heading = [title, address].filter(Boolean).join(' · ') || label;
      const remove = () => {
        this.clear();
        this.onUserSelectionChanged?.();
      };
      this.contextTray.setItems('browser-selection', [{
        id: 'browser-selection',
        kind: 'selection',
        label,
        icon: 'globe',
        ariaLabel: label,
        preview: {
          heading,
          content: selectedText,
          deleteLabel: t('common.remove'),
          onDelete: remove,
        },
        onRemove: remove,
      }]);
    } else {
      this.contextTray.clearItems('browser-selection');
    }
    this.updateContextRowVisibility();
  }

  updateContextRowVisibility(): void {
    this.onVisibilityChange?.();
  }

  getContext(): BrowserSelectionContext | null {
    return this.storedSelection;
  }

  hasSelection(): boolean {
    return this.storedSelection !== null;
  }

  clear(): void {
    this.pendingRead = null;
    this.storedSelection = null;
    this.updateIndicator();
  }
}
