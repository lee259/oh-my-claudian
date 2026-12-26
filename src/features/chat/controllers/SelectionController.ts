import type { EditorState } from '@codemirror/state';
import type { App, EventRef, WorkspaceLeaf } from 'obsidian';
import { MarkdownView, Notice } from 'obsidian';

import { t } from '@/i18n/i18n';
import { getVaultFileByPath } from '@/utils/obsidianCompat';
import { openIndexedVaultFile } from '@/utils/vaultNavigation';

import {
  selectionMatchesRanges,
  showRangeHighlight,
  showSelectionHighlight,
} from '../../../shared/components/SelectionHighlight';
import { type EditorSelectionContext, getEditorView } from '../../../utils/editor';
import type { StoredSelection } from '../state/types';
import type { ComposerContextTray } from '../ui/ComposerContextTray';
import { editorSelectionEvents } from './EditorSelectionEvents';
import { selectionLabel, selectionLineCount } from './NoteSelection';

const INPUT_HANDOFF_GRACE_MS = 1500;
/** Coalesce high-frequency drag selection updates so CM6 and Reading views stay responsive. */
const SELECTION_REFRESH_DEBOUNCE_MS = 120;
const SCROLLS = /auto|scroll/;

/** The element the selected text scrolls with, which a layer painted over that text must belong to. */
function scrollContainer(node: Node, boundary: HTMLElement): HTMLElement {
  const win = boundary.ownerDocument?.defaultView ?? (typeof window === 'undefined' ? null : window);
  if (!win || typeof win.getComputedStyle !== 'function') return boundary;
  const start = node.nodeType === 1 ? node as HTMLElement : node.parentElement;
  for (let el = start; el && boundary.contains(el); el = el.parentElement) {
    const { overflowY } = win.getComputedStyle(el);
    if (SCROLLS.test(overflowY) && el.scrollHeight > el.clientHeight) return el;
  }
  return boundary;
}

type FocusScopeInput = HTMLElement | HTMLElement[];
type TrackedSelection = StoredSelection & { editorSource?: Pick<EditorState, 'doc' | 'selection'> };

export class SelectionController {
  private app: App;
  private contextTray: ComposerContextTray;
  private inputEl: HTMLElement;
  private focusScopeEls: HTMLElement[];
  private onVisibilityChange: (() => void) | null;
  private onUserSelectionChanged: (() => void) | null;
  private owningLeaf: WorkspaceLeaf | null;
  private storedSelection: TrackedSelection | null = null;
  private inputHandoffGraceUntil: number | null = null;
  private hideHighlight: (() => void) | null = null;
  private selectionDocument: Document | null = null;
  private unsubscribeEditor: (() => void) | null = null;
  private handoffTimer: number | null = null;
  private refreshTimer: number | null = null;
  private windowBlurred = false;
  private started = false;
  private workspaceEventRefs: EventRef[] = [];
  private readonly focusScopePointerDownHandler = () => {
    if (this.refreshTimer !== null) this.flushRefreshSelection();
    if (!this.storedSelection) return;
    this.inputHandoffGraceUntil = Date.now() + INPUT_HANDOFF_GRACE_MS;
    const timerHost = this.getTimerHost();
    if (this.handoffTimer !== null) timerHost.clearTimeout(this.handoffTimer);
    this.handoffTimer = timerHost.setTimeout(() => {
      this.handoffTimer = null;
      this.flushRefreshSelection();
    }, INPUT_HANDOFF_GRACE_MS + 1);
  };
  private readonly focusScopeFocusInHandler = (event: FocusEvent) => {
    const relatedTarget = event.relatedTarget as Node | null;
    if (relatedTarget && this.isNodeWithinFocusScopes(relatedTarget)) return;
    if (this.refreshTimer !== null) this.flushRefreshSelection();
    this.showHighlight();
  };

  constructor(
    app: App,
    contextTray: ComposerContextTray,
    inputEl: HTMLElement,
    onVisibilityChange?: () => void,
    focusScopeEl?: FocusScopeInput,
    onUserSelectionChanged?: () => void,
    owningLeaf?: WorkspaceLeaf,
  ) {
    this.app = app;
    this.contextTray = contextTray;
    this.inputEl = inputEl;
    this.focusScopeEls = this.normalizeFocusScopes(focusScopeEl);
    this.onVisibilityChange = onVisibilityChange ?? null;
    this.onUserSelectionChanged = onUserSelectionChanged ?? null;
    this.owningLeaf = owningLeaf ?? null;
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.windowBlurred = false;
    this.inputEl.addEventListener('pointerdown', this.focusScopePointerDownHandler);
    for (const focusScopeEl of this.focusScopeEls) {
      if (focusScopeEl !== this.inputEl) {
        focusScopeEl.addEventListener('pointerdown', this.focusScopePointerDownHandler);
      }
      focusScopeEl.addEventListener('focusin', this.focusScopeFocusInHandler);
    }
    this.registerWorkspaceEvents();
    this.unsubscribeEditor = editorSelectionEvents.subscribe(view => {
      const active = this.app.workspace.getActiveViewOfType(MarkdownView);
      if (active?.editor && getEditorView(active.editor) === view) this.scheduleRefreshSelection();
    });
    this.inputEl.ownerDocument.addEventListener?.('visibilitychange', this.handleVisibilityChange);
    this.inputEl.ownerDocument.defaultView?.addEventListener?.('blur', this.handleWindowBlur);
    this.inputEl.ownerDocument.defaultView?.addEventListener?.('focus', this.handleWindowFocus);
    this.syncActiveEditor();
  }

  stop(): void {
    this.started = false;
    this.releaseWorkspaceEvents();
    this.unsubscribeEditor?.();
    this.unsubscribeEditor = null;
    this.setSelectionDocument(null);
    this.inputEl.ownerDocument.removeEventListener?.('visibilitychange', this.handleVisibilityChange);
    this.inputEl.ownerDocument.defaultView?.removeEventListener?.('blur', this.handleWindowBlur);
    this.inputEl.ownerDocument.defaultView?.removeEventListener?.('focus', this.handleWindowFocus);
    if (this.handoffTimer !== null) this.getTimerHost().clearTimeout(this.handoffTimer);
    this.handoffTimer = null;
    this.cancelScheduledRefresh();
    this.inputEl.removeEventListener('pointerdown', this.focusScopePointerDownHandler);
    for (const focusScopeEl of this.focusScopeEls) {
      if (focusScopeEl !== this.inputEl) {
        focusScopeEl.removeEventListener('pointerdown', this.focusScopePointerDownHandler);
      }
      focusScopeEl.removeEventListener('focusin', this.focusScopeFocusInHandler);
    }
    this.clear();
  }

  private registerWorkspaceEvents(): void {
    if (this.workspaceEventRefs.length > 0) return;
    const workspace = this.app.workspace as typeof this.app.workspace & {
      on?: (event: 'active-leaf-change' | 'layout-change' | 'file-open', callback: () => void) => EventRef;
    };
    if (!workspace.on) return;
    this.workspaceEventRefs = [
      workspace.on('active-leaf-change', () => this.syncActiveEditor()),
      workspace.on('layout-change', () => this.syncActiveEditor()),
      workspace.on('file-open', () => this.syncActiveEditor()),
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

  private syncActiveEditor(): void {
    if (!this.started) return;
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (view) {
      this.setSelectionDocument(view.containerEl?.ownerDocument ?? this.inputEl.ownerDocument);
      this.flushRefreshSelection();
      return;
    }
    this.setSelectionDocument(null);
    this.clearWhenMarkdownContextIsUnavailable();
  }

  private setSelectionDocument(doc: Document | null): void {
    if (this.selectionDocument === doc) return;
    this.selectionDocument?.removeEventListener?.('selectionchange', this.scheduleRefreshSelection);
    this.selectionDocument = doc;
    doc?.addEventListener?.('selectionchange', this.scheduleRefreshSelection);
  }

  private getTimerHost(): Pick<Window, 'setTimeout' | 'clearTimeout'> {
    const view = this.inputEl.ownerDocument.defaultView;
    if (view && typeof view.setTimeout === 'function' && typeof view.clearTimeout === 'function') {
      return view;
    }
    return window;
  }

  private cancelScheduledRefresh(): void {
    if (this.refreshTimer === null) return;
    this.getTimerHost().clearTimeout(this.refreshTimer);
    this.refreshTimer = null;
  }

  private readonly scheduleRefreshSelection = (): void => {
    if (!this.started) return;
    if (this.selectionDocument === this.inputEl.ownerDocument) {
      const active = this.selectionDocument.activeElement;
      if (active && this.inputEl.contains(active)) return;
    }
    const timerHost = this.getTimerHost();
    if (this.refreshTimer !== null) timerHost.clearTimeout(this.refreshTimer);
    this.refreshTimer = timerHost.setTimeout(() => {
      this.refreshTimer = null;
      this.refreshSelection();
    }, SELECTION_REFRESH_DEBOUNCE_MS);
  };

  private flushRefreshSelection(): void {
    this.cancelScheduledRefresh();
    this.refreshSelection();
  }

  private readonly refreshSelection = (): void => {
    const inputDocument = this.inputEl.ownerDocument;
    const focusedPopout = this.selectionDocument !== inputDocument && this.selectionDocument?.hasFocus?.();
    if (!this.started || (this.windowBlurred && !focusedPopout) || inputDocument.visibilityState === 'hidden') return;
    this.readSelection();
  };

  private readonly handleVisibilityChange = (): void => this.flushRefreshSelection();
  private readonly handleWindowBlur = (): void => { this.windowBlurred = true; };
  private readonly handleWindowFocus = (): void => {
    this.windowBlurred = false;
    this.syncActiveEditor();
  };

  dispose(): void {
    this.stop();
  }

  // ============================================
  // Selection Updates
  // ============================================

  private readSelection(): void {
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (!view) {
      // Keep the captured selection only while focus is transitioning into
      // the chat UI; any other leaf switch should drop stale prompt context.
      this.clearWhenMarkdownContextIsUnavailable();
      return;
    }

    // Reading/preview mode has no usable CM6 selection — use DOM selection instead
    if (view.getMode() === 'preview') {
      this.readPreviewSelection(view);
      return;
    }

    const editor = view.editor;
    const editorView = getEditorView(editor);
    if (!editorView) {
      this.clearWhenMarkdownContextIsUnavailable();
      return;
    }

    const notePath = view.file?.path || 'unknown';
    const state = editorView.state;
    const doc = state?.doc;
    const selection = state?.selection;
    const s = this.storedSelection;
    // CodeMirror document and selection values are immutable. A document edit
    // can change the selected text even when the selection itself is reused.
    if (s?.editorView === editorView && s.notePath === notePath
      && s.editorSource && s.editorSource.doc === doc && s.editorSource.selection === selection) {
      this.inputHandoffGraceUntil = null;
      return;
    }

    const selectedText = editor.getSelection();

    if (selectedText.trim()) {
      this.inputHandoffGraceUntil = null;
      const fromPos = editor.getCursor('from');
      const toPos = editor.getCursor('to');
      const from = editor.posToOffset(fromPos);
      const to = editor.posToOffset(toPos);
      const startLine = fromPos.line + 1; // 1-indexed for display

      const lineCount = selectionLineCount(selectedText);
      const editorSource = doc && selection ? { doc, selection } : undefined;

      const sameRange = s
        && s.editorView === editorView
        && s.from === from
        && s.to === to
        && s.notePath === notePath;
      const unchanged = sameRange
        && s.selectedText === selectedText
        && s.lineCount === lineCount
        && s.startLine === startLine;

      if (!unchanged) {
        if (s && !sameRange) {
          this.clearHighlight();
        }
        this.storedSelection = { notePath, selectedText, lineCount, startLine, from, to, editorView, editorSource };
        this.updateIndicator();
        this.onUserSelectionChanged?.();
      } else if (s) {
        s.editorSource = editorSource;
      }
    } else {
      this.handleDeselection();
    }
  }

  private readPreviewSelection(view: MarkdownView): void {
    const containerEl = view.containerEl;
    if (!containerEl) {
      this.clearWhenMarkdownContextIsUnavailable();
      return;
    }

    const selection = this.getDocumentSelection(containerEl.ownerDocument);
    const selectedText = selection?.toString() ?? '';

    if (selectedText.trim()) {
      const anchorNode = selection?.anchorNode;
      const focusNode = selection?.focusNode;
      if (
        (!anchorNode || !containerEl.contains(anchorNode))
        && (!focusNode || !containerEl.contains(focusNode))
      ) {
        this.handleDeselection();
        return;
      }

      this.inputHandoffGraceUntil = null;
      const notePath = view.file?.path || 'unknown';
      const lineCount = selectedText.split(/\r?\n/).length;
      const domRanges = this.cloneDOMRanges(selection);

      const unchanged = this.storedSelection
        && this.storedSelection.editorView === undefined
        && this.storedSelection.notePath === notePath
        && this.storedSelection.selectedText === selectedText
        && this.storedSelection.lineCount === lineCount
        && this.rangeListsMatch(this.storedSelection.domRanges, domRanges);

      if (!unchanged) {
        this.clearHighlight();
        const highlightHost = domRanges[0] ? scrollContainer(domRanges[0].startContainer, containerEl) : containerEl;
        this.storedSelection = { notePath, selectedText, lineCount, domRanges, highlightHost };
        this.updateIndicator();
        this.onUserSelectionChanged?.();
      }
    } else {
      this.handleDeselection();
    }
  }

  private rangesMatch(a: Range, b: Range): boolean {
    return a.startContainer === b.startContainer
      && a.startOffset === b.startOffset
      && a.endContainer === b.endContainer
      && a.endOffset === b.endOffset;
  }

  private rangeListsMatch(left: Range[] | undefined, right: Range[]): boolean {
    return left !== undefined
      && left.length === right.length
      && left.every((range, index) => this.rangesMatch(range, right[index]));
  }

  private cloneDOMRanges(selection: Selection | null): Range[] {
    if (!selection) return [];
    const ranges: Range[] = [];
    for (let i = 0; i < selection.rangeCount; i++) {
      ranges.push(selection.getRangeAt(i).cloneRange());
    }
    return ranges;
  }

  private getDocumentSelection(ownerDocument?: Document | null): Selection | null {
    if (ownerDocument && typeof ownerDocument.getSelection === 'function') {
      return ownerDocument.getSelection();
    }

    const fallbackDocument = this.inputEl.ownerDocument;
    if (fallbackDocument && typeof fallbackDocument.getSelection === 'function') {
      return fallbackDocument.getSelection();
    }

    return null;
  }

  private getActiveElement(ownerDocument?: Document | null): Element | null {
    return ownerDocument?.activeElement ?? this.inputEl.ownerDocument?.activeElement ?? null;
  }

  private normalizeFocusScopes(focusScopeEl?: FocusScopeInput): HTMLElement[] {
    const focusScopes = Array.isArray(focusScopeEl)
      ? focusScopeEl
      : [focusScopeEl ?? this.inputEl];
    return Array.from(new Set(focusScopes.filter(Boolean)));
  }

  private getFocusScopeOwnerDocument(): Document | null {
    return this.focusScopeEls[0]?.ownerDocument ?? this.inputEl.ownerDocument ?? null;
  }

  private isNodeWithinFocusScopes(node: Node): boolean {
    return this.focusScopeEls.some((focusScopeEl) =>
      node === focusScopeEl || focusScopeEl.contains(node)
    );
  }

  private isFocusWithinChatSidebar(): boolean {
    const activeElement = this.getActiveElement(this.getFocusScopeOwnerDocument()) as Node | null;
    if (activeElement !== null && this.isNodeWithinFocusScopes(activeElement)) {
      return true;
    }

    return this.owningLeaf !== null
      && this.app.workspace.getMostRecentLeaf() === this.owningLeaf;
  }

  private isNativeEditorSelectionVisible(sel: StoredSelection): boolean {
    if (!sel.editorView || sel.from === undefined || sel.to === undefined) {
      return false;
    }

    const activeElement = this.getActiveElement(sel.editorView.dom.ownerDocument) as Node | null;
    if (activeElement === null || !sel.editorView.dom.contains(activeElement)) {
      return false;
    }

    const cmSel = sel.editorView.state.selection.main;
    return cmSel.from === sel.from && cmSel.to === sel.to;
  }

  private isNativePreviewSelectionVisible(ranges: Range[]): boolean {
    if (this.isFocusWithinChatSidebar()) {
      return false;
    }

    const selection = this.getDocumentSelection(this.getFocusScopeOwnerDocument());
    return selection !== null && selectionMatchesRanges(selection, ranges);
  }

  private clearWhenMarkdownContextIsUnavailable(): void {
    if (!this.storedSelection) return;
    if (this.isFocusWithinChatSidebar()) {
      this.inputHandoffGraceUntil = null;
      return;
    }
    if (this.inputHandoffGraceUntil !== null && Date.now() <= this.inputHandoffGraceUntil) {
      return;
    }

    this.inputHandoffGraceUntil = null;
    this.clearHighlight();
    this.storedSelection = null;
    this.updateIndicator();
    this.onUserSelectionChanged?.();
  }

  private handleDeselection(): void {
    if (!this.storedSelection) return;
    if (this.isFocusWithinChatSidebar()) {
      this.inputHandoffGraceUntil = null;
      return;
    }

    if (this.inputHandoffGraceUntil !== null && Date.now() <= this.inputHandoffGraceUntil) {
      return;
    }

    this.inputHandoffGraceUntil = null;
    this.clearHighlight();
    this.storedSelection = null;
    this.updateIndicator();
    this.onUserSelectionChanged?.();
  }

  // ============================================
  // Highlight Management
  // ============================================

  showHighlight(): void {
    if (this.refreshTimer !== null) this.flushRefreshSelection();
    const sel = this.storedSelection;
    if (!sel) return;

    // Edit mode: prefer native CM6 unfocused selection (.cm-selectionBackground)
    if (sel.editorView && sel.from !== undefined && sel.to !== undefined) {
      if (this.isNativeEditorSelectionVisible(sel)) {
        // Native is showing — clear any stale stand-in
        this.clearHighlight();
        return;
      }
      // Native selection not visible (e.g., input has focus) — show stand-in
      this.hideHighlight = showSelectionHighlight(sel.editorView, sel.from, sel.to);
      return;
    }

    // Preview mode: prefer native DOM selection (::selection)
    if (sel.domRanges?.length) {
      if (this.isNativePreviewSelectionVisible(sel.domRanges)) {
        // Native is showing — clear any stale stand-in
        this.clearHighlight();
        return;
      }
      // Native selection not visible (e.g., input has focus) — show stand-in
      const validRanges = sel.domRanges.filter(r => r.startContainer.isConnected);
      const host = sel.highlightHost?.isConnected ? sel.highlightHost : null;
      if (validRanges.length && host) {
        this.hideHighlight = showRangeHighlight(validRanges, host);
      } else {
        this.clearHighlight();
      }
    }
  }

  private clearHighlight(): void {
    this.hideHighlight?.();
    this.hideHighlight = null;
  }

  // ============================================
  // Indicator
  // ============================================

  private async revealSource(selection: TrackedSelection): Promise<void> {
    if (selection !== this.storedSelection) return;
    const { editorView, domRanges, notePath, startLine } = selection;
    const source = editorView?.dom ?? domRanges?.[0]?.startContainer;
    const leaf = source?.isConnected && this.app.workspace.getLeavesOfType('markdown').find(({ view }) =>
      view instanceof MarkdownView && view.file?.path === notePath && view.containerEl.contains(source));
    if (!leaf) {
      const file = getVaultFileByPath(this.app, notePath);
      if (file) await openIndexedVaultFile(this.app, file, false, startLine === undefined ? undefined : startLine - 1);
      return;
    }

    try {
      await this.app.workspace.revealLeaf(leaf);
    } catch {
      new Notice(t('chat.composer.fileOpenFailed'));
      return;
    }
    const view = leaf.view;
    if (!(view instanceof MarkdownView) || view.file?.path !== notePath || !view.containerEl.contains(source)) return;
    if (editorView) {
      const from = view.editor.getCursor('from');
      const to = view.editor.getCursor('to');
      view.editor.scrollIntoView({ from, to }, true);
      view.editor.focus();
    } else if (domRanges?.length && domRanges.every(range => view.containerEl.contains(range.commonAncestorContainer))) {
      const native = view.containerEl.ownerDocument.getSelection();
      native?.removeAllRanges();
      for (const range of domRanges) native?.addRange(range);
      source.parentElement?.scrollIntoView({ block: 'center' });
    }
  }

  private updateIndicator(): void {
    if (this.storedSelection) {
      const selection = this.storedSelection;
      const { notePath, selectedText, startLine, lineCount } = selection;
      const label = notePath.slice(notePath.lastIndexOf('/') + 1).replace(/\.md$/i, '');
      const detail = startLine === undefined ? undefined
        : lineCount === 1 ? String(startLine) : `${startLine}–${startLine + lineCount - 1}`;
      const heading = selectionLabel(notePath, selectedText, startLine);
      const remove = () => {
        this.clear();
        this.onUserSelectionChanged?.();
      };
      this.contextTray.setItems('editor-selection', [{
        id: 'editor-selection',
        kind: 'selection',
        label,
        icon: 'text-select',
        detail,
        ariaLabel: heading,
        onActivate: () => { void this.revealSource(selection); },
        preview: {
          heading: notePath,
          content: selectedText,
          deleteLabel: t('common.remove'),
          onDelete: remove,
        },
        onRemove: remove,
      }]);
    } else {
      this.contextTray.clearItems('editor-selection');
    }
    this.updateContextRowVisibility();
  }

  updateContextRowVisibility(): void {
    this.onVisibilityChange?.();
  }

  // ============================================
  // Context Access
  // ============================================

  getContext(): EditorSelectionContext | null {
    if (this.refreshTimer !== null) this.flushRefreshSelection();
    if (!this.storedSelection) return null;
    return {
      notePath: this.storedSelection.notePath,
      mode: 'selection',
      selectedText: this.storedSelection.selectedText,
      lineCount: this.storedSelection.lineCount,
      ...(this.storedSelection.startLine !== undefined && { startLine: this.storedSelection.startLine }),
    };
  }

  hasSelection(): boolean {
    if (this.refreshTimer !== null) this.flushRefreshSelection();
    return this.storedSelection !== null;
  }

  // ============================================
  // Clear
  // ============================================

  clear(): void {
    this.inputHandoffGraceUntil = null;
    this.clearHighlight();
    this.storedSelection = null;
    this.updateIndicator();
  }
}
