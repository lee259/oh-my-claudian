import type { App, EventRef } from 'obsidian';
import { Notice, TFile, TFolder } from 'obsidian';
import * as path from 'path';

import type { ComposerInputElement } from '@/shared/components/ComposerInput';
import { revealVaultItem } from '@/utils/vaultNavigation';

import type { McpServerManager } from '../../../core/mcp/McpServerManager';
import { t } from '../../../i18n/i18n';
import type { AgentMentionProvider } from '../../../shared/mention/MentionDropdownController';
import { MentionDropdownController } from '../../../shared/mention/MentionDropdownController';
import { VaultMentionDataProvider } from '../../../shared/mention/VaultMentionDataProvider';
import {
  createExternalContextLookupGetter,
  isMentionStart,
  resolveExternalMentionAtIndex,
} from '../../../utils/contextMentionResolver';
import { buildExternalContextDisplayEntries, validateFilePath } from '../../../utils/externalContext';
import { externalContextScanner } from '../../../utils/externalContextScanner';
import {
  getVaultPath,
  isPathWithinDirectory,
  isPathWithinVault,
  normalizeLiteralPathForVault,
  normalizePathForFilesystem,
  rewriteVaultPathAfterRename,
} from '../../../utils/path';
import { formatSelectionQuote } from '../controllers/MessageQuoteController';
import { ComposerContextTray } from './ComposerContextTray';
import { isImageDrop } from './ComposerDrop';
import { dispatchComposerInputEvent } from './ComposerInputEvents';
import { FileContextState } from './file-context/state/FileContextState';
import { FileChipsView } from './file-context/view/FileChipsView';
import { isPdfFile } from './PdfText';
import { PdfTextModal } from './PdfTextModal';

/**
 * Metadata-driven exclusion verdict for a note. `unknown` means the cache has
 * not resolved yet, so exclusion cannot be ruled out (fail closed).
 */
type ExcludedTagState = 'excluded' | 'not-excluded' | 'unknown';

export interface FileContextCallbacks {
  getExcludedTags: () => string[];
  getAutoAttachFocusedNote?: () => boolean;
  onChipsChanged?: () => void;
  onUserChipsChanged?: () => void;
  onCurrentNoteChanged?: (notePath: string | null) => void;
  onScopeChanged?: (notePath: string | null) => void;
  getExternalContexts?: () => string[];
  /** Called when an agent is selected from the @ mention dropdown. */
  onAgentMentionSelect?: (agentId: string) => void;
}

export class FileContextManager {
  private app: App;
  private callbacks: FileContextCallbacks;
  private dropdownContainerEl: HTMLElement;
  private inputEl: ComposerInputElement;
  private state: FileContextState;
  private mentionDataProvider: VaultMentionDataProvider;
  private chipsView: FileChipsView;
  private mentionDropdown: MentionDropdownController;
  private ownedContextTray: ComposerContextTray | null = null;
  private deleteEventRef: EventRef | null = null;
  private renameEventRef: EventRef | null = null;
  private pdfGeneration = 0;
  private cancelPdfPicker?: () => void;
  private dragDepth = 0;
  private dropTargetEl: HTMLElement | null = null;
  private dropOverlayEl: HTMLElement | null = null;
  private dragEnterHandler: ((event: DragEvent) => void) | null = null;
  private dragOverHandler: ((event: DragEvent) => void) | null = null;
  private dragLeaveHandler: ((event: DragEvent) => void) | null = null;
  private dropHandler: ((event: DragEvent) => void) | null = null;

  // Current note (shown as chip)
  private suppressFocusedNote = false;
  private dismissedNote: string | null = null;
  private currentNotePath: string | null = null;
  private manualFiles = new Set<string>();

  // MCP server support
  private onMcpMentionChange: ((servers: Set<string>) => void) | null = null;

  constructor(
    app: App,
    chipsContainerEl: HTMLElement,
    inputEl: ComposerInputElement,
    callbacks: FileContextCallbacks,
    dropdownContainerEl?: HTMLElement,
    contextTray?: ComposerContextTray,
  ) {
    this.app = app;
    this.dropdownContainerEl = dropdownContainerEl ?? chipsContainerEl;
    this.inputEl = inputEl;
    this.callbacks = callbacks;

    this.state = new FileContextState();
    this.mentionDataProvider = new VaultMentionDataProvider(this.app);

    const resolvedContextTray = contextTray ?? new ComposerContextTray(chipsContainerEl);
    if (!contextTray) {
      this.ownedContextTray = resolvedContextTray;
    }
    this.chipsView = new FileChipsView(resolvedContextTray, {
      onRemoveAttachment: (filePath) => {
        this.manualFiles.delete(filePath);
        this.state.detachFile(filePath);
        if (filePath === this.currentNotePath) {
          this.dismissedNote = filePath;
          this.currentNotePath = null;
          this.callbacks.onCurrentNoteChanged?.(null);
          this.refreshCurrentNoteChip();
        } else {
          this.renderAttachedFiles();
        }
        this.callbacks.onUserChipsChanged?.();
      },
      onActivatePath: (filePath) => this.activateContextPath(filePath),
    });

    this.mentionDropdown = new MentionDropdownController(
      this.dropdownContainerEl,
      this.inputEl,
      {
        onMcpMentionChange: (servers) => this.onMcpMentionChange?.(servers),
        onAgentMentionSelect: (agentId) => this.callbacks.onAgentMentionSelect?.(agentId),
        getMentionedMcpServers: () => this.state.getMentionedMcpServers(),
        setMentionedMcpServers: (mentions) => this.state.setMentionedMcpServers(mentions),
        addMentionedMcpServer: (name) => this.state.addMentionedMcpServer(name),
        getExternalContexts: () => this.callbacks.getExternalContexts?.() || [],
        getCachedVaultFolders: () => this.mentionDataProvider.getCachedVaultFolders(),
        getCachedVaultFiles: () => this.mentionDataProvider.getCachedVaultFiles(),
        getFolderRecencies: () => this.mentionDataProvider.getFolderRecencies(),
      }
    );
    this.setupDragAndDrop();
    this.inputEl.addEventListener('focusin', this.refreshFocusedNote);

    this.deleteEventRef = this.app.vault.on('delete', (file) => {
      if (file instanceof TFile || file instanceof TFolder) {
        this.handleFileDeleted(file.path, file instanceof TFolder);
      }
    });

    this.renameEventRef = this.app.vault.on('rename', (file, oldPath) => {
      if (file instanceof TFile || file instanceof TFolder) {
        this.handleFileRenamed(oldPath, file.path, file instanceof TFolder);
      }
    });
  }

  /** Returns the current note path (shown as chip). */
  getCurrentNotePath(): string | null {
    return this.currentNotePath;
  }

  getAttachedFiles(): Set<string> {
    return this.state.getAttachedFiles();
  }

  getManualFiles(): string[] {
    return [...this.manualFiles];
  }

  private editPicks?: Set<string>;

  canSendPromptFile(filePath: string): boolean {
    if (!path.isAbsolute(filePath)) return this.resolveRestorableFile(filePath) === filePath;
    const vault = getVaultPath(this.app);
    if (vault && isPathWithinVault(filePath, vault)) return false;
    const allowed = this.editPicks?.has(filePath)
      || this.callbacks.getExternalContexts?.().some(root => isPathWithinDirectory(filePath, root));
    return !!allowed && validateFilePath(filePath).valid;
  }

  resolveRestorableFile(filePath: string): string | null {
    const vaultPath = getVaultPath(this.app);
    const relative = normalizeLiteralPathForVault(filePath, vaultPath);
    if (!relative || path.posix.isAbsolute(relative) || path.win32.isAbsolute(relative)
      || relative.split('/').includes('..') || (vaultPath && !isPathWithinVault(relative, vaultPath))) return null;
    const file = this.app.vault.getAbstractFileByPath(relative);
    return file instanceof TFile && this.getExcludedTagState(file) === 'not-excluded' ? relative : null;
  }

  /** Reattach saved file references using the current vault and context policy. */
  restoreAttachedVaultFiles(filePaths: readonly string[]): void {
    let changed = false;
    for (const filePath of filePaths) {
      const relative = this.resolveRestorableFile(filePath);
      if (!relative || this.manualFiles.has(relative)) continue;
      this.manualFiles.add(relative);
      this.state.attachFile(relative);
      changed = true;
    }
    if (!changed) return;
    this.renderAttachedFiles();
    this.callbacks.onUserChipsChanged?.();
  }

  restoreSessionContext(context: { files: string[]; manualFiles?: string[]; currentNoteSent: boolean; sessionStarted: boolean }, restoredCurrentNote?: string): void {
    this.manualFiles = new Set(context.manualFiles ?? []);
    const files = this.callbacks.getAutoAttachFocusedNote?.() === false && restoredCurrentNote && !this.manualFiles.has(restoredCurrentNote)
      ? context.files.filter(file => file !== restoredCurrentNote)
      : context.files;
    this.state.setAttachedFiles(files);
    if (context.currentNoteSent) this.state.markCurrentNoteSent();
    else this.state.markCurrentNoteChanged();
    if (context.sessionStarted) this.state.startSession();
    this.renderAttachedFiles();
  }

  /** Reveals a vault file or folder in the file explorer; external paths are not navigable here. */
  activateContextPath(rawPath: string): void {
    const vaultPath = getVaultPath(this.app);
    let vaultRelativePath = this.normalizePathForVault(rawPath);
    if (
      !vaultRelativePath
      && vaultPath
      && normalizePathForFilesystem(rawPath) === normalizePathForFilesystem(vaultPath)
    ) {
      vaultRelativePath = '';
    }

    if (vaultRelativePath === null || path.isAbsolute(vaultRelativePath)) {
      new Notice(t('chat.composer.contextPathNotInVault'));
      return;
    }

    const target = vaultRelativePath === ''
      ? this.app.vault.getRoot()
      : this.app.vault.getAbstractFileByPath(vaultRelativePath);
    if (!(target instanceof TFile || target instanceof TFolder)) {
      new Notice(t('chat.composer.contextPathNotInVault'));
      return;
    }

    void revealVaultItem(this.app, target);
  }

  addExternalFiles(paths: readonly string[]): void {
    let changed = false;
    for (const filePath of paths) {
      const normalizedPath = normalizePathForFilesystem(filePath);
      this.editPicks?.add(normalizedPath);
      if (!path.isAbsolute(normalizedPath) || this.state.getAttachedFiles().has(normalizedPath)) continue;
      this.state.attachFile(normalizedPath);
      changed = true;
    }
    if (!changed) return;
    this.renderAttachedFiles();
    this.callbacks.onUserChipsChanged?.();
  }

  openPdfPicker(): void {
    this.cancelPdfPicker?.();
    const ownerDoc = this.inputEl.ownerDocument;
    const ownerWin = ownerDoc.defaultView ?? window;
    const picker = ownerDoc.body.createEl('input', {
      attr: { type: 'file', accept: '.pdf,application/pdf', hidden: '' },
    });
    const generation = this.pdfGeneration;
    let timer: number | undefined;
    const cleanup = () => {
      if (this.cancelPdfPicker !== cleanup) return;
      this.cancelPdfPicker = undefined;
      ownerWin.clearTimeout(timer);
      ownerWin.removeEventListener('focus', handleWindowFocus);
      picker.removeEventListener('change', handleChange);
      picker.removeEventListener('cancel', cleanup);
      picker.remove();
    };
    const handleWindowFocus = () => {
      // Some hosts return focus before delivering the selected file.
      timer = ownerWin.setTimeout(cleanup, 300);
    };
    const handleChange = () => {
      const file = picker.files?.[0];
      cleanup();
      if (file && generation === this.pdfGeneration) this.previewPdf(file);
    };
    this.cancelPdfPicker = cleanup;
    picker.addEventListener('change', handleChange);
    picker.addEventListener('cancel', cleanup);
    ownerWin.addEventListener('focus', handleWindowFocus, { once: true });
    picker.click();
  }

  private previewPdf(file: File): void {
    const generation = this.pdfGeneration;
    new PdfTextModal(this.app, file, text => {
      const input = this.inputEl;
      if (generation !== this.pdfGeneration || !input.isConnected || !input.isShown()) return false;
      const end = input.value.length;
      input.setRangeText((end ? '\n\n' : '') + formatSelectionQuote(text) + '\n\n', end, end, 'end');
      dispatchComposerInputEvent(input);
      input.focus();
      return true;
    }).open();
  }

  private readonly onPdfTransfer = (event: ClipboardEvent | DragEvent) => {
    const data = 'clipboardData' in event ? event.clipboardData : event.dataTransfer;
    const files = Array.from(data?.files ?? []);
    if (!files.some(isPdfFile)) return;
    event.preventDefault();
    event.stopPropagation();
    this.dragDepth = 0;
    this.dropOverlayEl?.addClass('claudian-hidden');
    if (files.length !== 1) {
      new Notice(t('chat.composer.pdfLimit'));
      return;
    }
    this.previewPdf(files[0]);
  };

  openMentionPicker(): void {
    const selectionStart = this.inputEl.selectionStart ?? this.inputEl.value.length;
    const selectionEnd = this.inputEl.selectionEnd ?? selectionStart;
    this.inputEl.setRangeText('@', selectionStart, selectionEnd, 'end');
    this.inputEl.focus();
    this.inputEl.dispatchEvent(new Event('input', { bubbles: true }));
  }

  /** Checks whether current note should be sent for this session. */
  shouldSendCurrentNote(notePath?: string | null): boolean {
    const resolvedPath = notePath ?? this.currentNotePath;
    return !!resolvedPath && !this.state.hasSentCurrentNote();
  }

  /** Marks current note as sent (call after sending a message). */
  markCurrentNoteSent(path = this.currentNotePath) {
    if (path && path === this.currentNotePath) this.state.markCurrentNoteSent();
  }

  isSessionStarted(): boolean {
    return this.state.isSessionStarted();
  }

  startSession() {
    this.suppressFocusedNote = false;
    this.state.startSession();
  }

  private draftEvents?: Array<() => void>;

  beginPromptEdit(paths: string[]): () => void {
    const { state, manualFiles, currentNotePath, dismissedNote, suppressFocusedNote } = this;
    this.cancelPdfPicker?.();
    this.pdfGeneration++;
    this.draftEvents = [];
    this.editPicks = new Set();
    this.suppressFocusedNote = true;
    this.currentNotePath = null;
    this.state = new FileContextState();
    this.manualFiles = new Set(paths);
    this.state.setAttachedFiles(paths);
    this.refreshCurrentNoteChip();
    return () => {
      this.cancelPdfPicker?.();
      this.pdfGeneration++;
      const events = this.draftEvents;
      this.draftEvents = undefined;
      this.editPicks = undefined;
      this.state = state;
      this.manualFiles = manualFiles;
      this.currentNotePath = currentNotePath;
      this.dismissedNote = dismissedNote;
      this.suppressFocusedNote = suppressFocusedNote;
      for (const apply of events ?? []) apply();
      this.refreshCurrentNoteChip();
    };
  }

  prepareHandoffDraft(): void {
    this.resetForNewConversation();
    this.suppressFocusedNote = true;
    this.callbacks.onCurrentNoteChanged?.(null);
    this.renderAttachedFiles();
  }

  /** Resets state for a new conversation. */
  resetForNewConversation() {
    this.cancelPdfPicker?.();
    this.pdfGeneration++;
    // Reactivating an unsent handoff reinitializes the welcome surface.
    if (this.suppressFocusedNote && this.inputEl.value.trim()) return;
    this.suppressFocusedNote = false;
    this.manualFiles.clear();
    this.dismissedNote = null;
    this.currentNotePath = null;
    this.state.resetForNewConversation();
    this.refreshCurrentNoteChip();
  }

  /** Resets state for loading an existing conversation. */
  resetForLoadedConversation(hasMessages: boolean) {
    this.cancelPdfPicker?.();
    this.pdfGeneration++;
    this.suppressFocusedNote = false;
    this.manualFiles.clear();
    this.dismissedNote = null;
    this.currentNotePath = null;
    this.state.resetForLoadedConversation(hasMessages);
    this.refreshCurrentNoteChip();
  }

  /** Sets current note (for restoring persisted state). */
  setCurrentNote(notePath: string | null) {
    if (this.callbacks.getAutoAttachFocusedNote?.() === false) return;
    this.currentNotePath = notePath;
    if (notePath) {
      this.state.attachFile(notePath);
    }
    this.refreshCurrentNoteChip();
  }

  /** Auto-attaches the currently focused file (for new sessions). */
  autoAttachActiveFile() {
    if (this.suppressFocusedNote || !this.isLocalFocus()) return;
    if (this.callbacks.getAutoAttachFocusedNote?.() === false) return;
    const activeFile = this.app.workspace.getActiveFile();
    if (activeFile?.path && activeFile.path !== this.dismissedNote && this.getExcludedTagState(activeFile) === 'not-excluded') {
      this.currentNotePath = activeFile.path;
      this.state.attachFile(activeFile.path);
      this.refreshCurrentNoteChip();
    }
  }

  refreshAutoAttachSetting(): void {
    if (this.callbacks.getAutoAttachFocusedNote?.() !== false) {
      this.reconcileCurrentNote(this.app.workspace.getActiveFile(), false);
      return;
    }
    const previous = this.currentNotePath;
    if (!previous) return;
    this.currentNotePath = null;
    if (!this.manualFiles.has(previous)) this.state.detachFile(previous);
    this.state.markCurrentNoteChanged();
    this.callbacks.onCurrentNoteChanged?.(null);
    this.refreshCurrentNoteChip();
  }

  /** File-open events only reach the active conversation. Recheck when returning to a retained composer. */
  readonly refreshFocusedNote = (): void => {
    if (this.suppressFocusedNote) return;
    if (this.callbacks.getAutoAttachFocusedNote?.() === false) {
      this.refreshAutoAttachSetting();
      return;
    }
    this.reconcileCurrentNote(this.app.workspace.getActiveFile(), false);
  };

  /** Handles file open event. */
  handleFileOpen(file: TFile) {
    this.reconcileCurrentNote(file, true);
  }

  /**
   * Re-evaluates the auto-linked current note after a metadata cache change.
   * Pass `null` when the changed file is unknown (cache-wide resolution).
   */
  handleActiveFileMetadataChanged(file: TFile | null) {
    const activeFile = this.app.workspace.getActiveFile();
    if (file !== null && activeFile?.path !== file.path) return;
    this.reconcileCurrentNote(activeFile, false);
  }

  markFileCacheDirty() {
    this.mentionDataProvider.markFilesDirty();
  }

  markFolderCacheDirty() {
    this.mentionDataProvider.markFoldersDirty();
  }

  /** Handles input changes to detect @ mentions. */
  handleInputChange() {
    this.mentionDropdown.handleInputChange();
  }

  /** Handles keyboard navigation in mention dropdown. Returns true if handled. */
  handleMentionKeydown(e: KeyboardEvent): boolean {
    return this.mentionDropdown.handleKeydown(e);
  }

  isMentionDropdownVisible(): boolean {
    return this.mentionDropdown.isVisible();
  }

  hideMentionDropdown() {
    this.mentionDropdown.hide();
  }

  containsElement(el: Node): boolean {
    return this.mentionDropdown.containsElement(el);
  }

  transformContextMentions(text: string): string {
    const externalContexts = this.callbacks.getExternalContexts?.() || [];
    if (externalContexts.length === 0 || !text.includes('@')) return text;

    const contextEntries = buildExternalContextDisplayEntries(externalContexts)
      .sort((a, b) => b.displayNameLower.length - a.displayNameLower.length);
    const getContextLookup = createExternalContextLookupGetter(
      contextRoot => externalContextScanner.scanPaths([contextRoot])
    );

    let replaced = false;
    let cursor = 0;
    const chunks: string[] = [];

    for (let index = 0; index < text.length; index++) {
      if (!isMentionStart(text, index)) continue;

      const resolved = resolveExternalMentionAtIndex(text, index, contextEntries, getContextLookup);
      if (!resolved) continue;

      chunks.push(text.slice(cursor, index));
      chunks.push(`${resolved.resolvedPath}${resolved.trailingPunctuation}`);
      cursor = resolved.endIndex;
      index = resolved.endIndex - 1;
      replaced = true;
    }

    if (!replaced) return text;
    chunks.push(text.slice(cursor));
    return chunks.join('');
  }

  /** Cleans up event listeners (call on view close). */
  destroy() {
    this.inputEl.removeEventListener('focusin', this.refreshFocusedNote);
    this.cancelPdfPicker?.();
    this.pdfGeneration++;
    this.dropTargetEl?.removeEventListener('paste', this.onPdfTransfer, true);
    this.dropTargetEl?.removeEventListener('drop', this.onPdfTransfer, true);
    if (this.deleteEventRef) this.app.vault.offref(this.deleteEventRef);
    if (this.renameEventRef) this.app.vault.offref(this.renameEventRef);
    this.mentionDropdown.destroy();
    this.chipsView.destroy();
    this.ownedContextTray?.destroy();
    this.ownedContextTray = null;
    if (this.dropTargetEl) {
      if (this.dragEnterHandler) this.dropTargetEl.removeEventListener('dragenter', this.dragEnterHandler as EventListener);
      if (this.dragOverHandler) this.dropTargetEl.removeEventListener('dragover', this.dragOverHandler as EventListener);
      if (this.dragLeaveHandler) this.dropTargetEl.removeEventListener('dragleave', this.dragLeaveHandler as EventListener);
      if (this.dropHandler) this.dropTargetEl.removeEventListener('drop', this.dropHandler as EventListener);
    }
    this.dropOverlayEl?.remove();
    this.dropTargetEl = null;
    this.dropOverlayEl = null;
  }

  /** Normalizes a file path to be vault-relative with forward slashes. */
  normalizePathForVault(rawPath: string | undefined | null): string | null {
    const vaultPath = getVaultPath(this.app);
    return normalizeLiteralPathForVault(rawPath, vaultPath);
  }

  private setupDragAndDrop(): void {
    if (typeof this.inputEl.closest !== 'function') return;
    const target = this.inputEl.closest<HTMLElement>('.claudian-input-wrapper');
    if (!target) return;
    if (typeof (target as HTMLElement & { createDiv?: unknown }).createDiv !== 'function') return;
    const overlay = target.createDiv({
      cls: 'claudian-file-drop-overlay claudian-hidden',
      text: t('chat.composer.dropFiles'),
    });
    this.dragEnterHandler = (event) => {
      event.preventDefault();
      this.dragDepth += 1;
      overlay.removeClass('claudian-hidden');
    };
    this.dragOverHandler = (event) => event.preventDefault();
    this.dragLeaveHandler = (event) => {
      event.preventDefault();
      this.dragDepth = Math.max(0, this.dragDepth - 1);
      if (this.dragDepth === 0) overlay.addClass('claudian-hidden');
    };
    this.dropHandler = (event) => {
      event.preventDefault();
      this.dragDepth = 0;
      overlay.addClass('claudian-hidden');
      if (isImageDrop(event)) return;
      const paths = this.resolveDroppedPaths(event.dataTransfer);
      for (const path of paths) this.attachDroppedPath(path);
    };
    target.addEventListener('paste', this.onPdfTransfer, true);
    target.addEventListener('drop', this.onPdfTransfer, true);
    target.addEventListener('dragenter', this.dragEnterHandler as EventListener);
    target.addEventListener('dragover', this.dragOverHandler as EventListener);
    target.addEventListener('dragleave', this.dragLeaveHandler as EventListener);
    target.addEventListener('drop', this.dropHandler as EventListener);
    this.dropTargetEl = target;
    this.dropOverlayEl = overlay;
  }

  private resolveDroppedPaths(dataTransfer: DataTransfer | null): string[] {
    if (!dataTransfer) return [];
    const paths: string[] = [];
    const text = dataTransfer.getData('text/plain');
    const uriList = dataTransfer.getData('text/uri-list');
    for (const candidate of [text, uriList]) {
      if (!candidate) continue;
      const uri = candidate.trim().split('\n').find(value => /^obsidian:\/\/open\?/i.test(value));
      if (!uri) continue;
      try {
        const filePath = new URL(uri).searchParams.get('file');
        if (filePath) paths.push(filePath);
      } catch {
        const filePath = uri.match(/[?&]file=([^&]+)/i)?.[1];
        if (filePath) paths.push(decodeURIComponent(filePath));
      }
    }
    for (const file of Array.from(dataTransfer.files ?? [])) {
      const rawPath = (file as File & { path?: string }).path;
      if (rawPath) paths.push(rawPath);
    }
    return [...new Set(paths)];
  }

  private attachDroppedPath(rawPath: string): void {
    const normalized = this.normalizePathForVault(rawPath);
    if (!normalized) return;
    const abstract = this.app.vault.getAbstractFileByPath(normalized);
    const path = abstract instanceof TFolder && !normalized.endsWith('/') ? `${normalized}/` : normalized;
    this.manualFiles.add(path);
    this.state.attachFile(path);
    this.renderAttachedFiles();
    this.callbacks.onUserChipsChanged?.();
  }

  private refreshCurrentNoteChip(): void {
    this.chipsView.renderCurrentNote(this.currentNotePath);
    this.callbacks.onScopeChanged?.(this.currentNotePath);
    this.renderAttachedFiles();
    this.callbacks.onChipsChanged?.();
  }

  private renderAttachedFiles(): void {
    this.chipsView.renderAttachedFiles(this.state.getAttachedFiles(), this.currentNotePath);
  }

  private handleFileRenamed(
    oldPath: string,
    newPath: string,
    includeDescendants = false,
  ): void {
    this.draftEvents?.push(() => this.handleFileRenamed(oldPath, newPath, includeDescendants));
    const normalizedOld = this.normalizePathForVault(oldPath);
    const normalizedNew = this.normalizePathForVault(newPath);
    if (!normalizedOld || !normalizedNew) return;

    let needsUpdate = false;

    if (this.dismissedNote) {
      this.dismissedNote = rewriteVaultPathAfterRename(this.dismissedNote, normalizedOld, normalizedNew, includeDescendants)
        ?? this.dismissedNote;
    }
    const renamedCurrentNote = this.currentNotePath
      ? rewriteVaultPathAfterRename(
          this.currentNotePath,
          normalizedOld,
          normalizedNew,
          includeDescendants,
        )
      : null;
    if (renamedCurrentNote) {
      this.currentNotePath = renamedCurrentNote;
      needsUpdate = true;
    }

    for (const attachedPath of [...this.state.getAttachedFiles()]) {
      const renamedAttachedPath = rewriteVaultPathAfterRename(
        attachedPath,
        normalizedOld,
        normalizedNew,
        includeDescendants,
      );
      if (!renamedAttachedPath) continue;

      this.state.detachFile(attachedPath);
      this.state.attachFile(renamedAttachedPath);
      if (this.manualFiles.delete(attachedPath)) this.manualFiles.add(renamedAttachedPath);
      needsUpdate = true;
    }

    if (needsUpdate) {
      this.refreshCurrentNoteChip();
    }
  }

  private handleFileDeleted(deletedPath: string, includeDescendants = false): void {
    this.draftEvents?.push(() => this.handleFileDeleted(deletedPath, includeDescendants));
    const normalized = this.normalizePathForVault(deletedPath);
    if (!normalized) return;
    const deleted = normalized.replace(/\/+$/, '');
    const matches = (candidate: string): boolean => {
      const value = candidate.replace(/\/+$/, '');
      return value === deleted || (includeDescendants && value.startsWith(`${deleted}/`));
    };
    for (const filePath of this.manualFiles) {
      if (matches(filePath)) this.manualFiles.delete(filePath);
    }

    let needsUpdate = false;

    if (this.dismissedNote && matches(this.dismissedNote)) this.dismissedNote = null;
    // Clear current note if deleted
    if (this.currentNotePath && matches(this.currentNotePath)) {
      this.currentNotePath = null;
      this.state.markCurrentNoteChanged();
      this.callbacks.onCurrentNoteChanged?.(null);
      needsUpdate = true;
    }

    // Remove from attached files
    for (const filePath of [...this.state.getAttachedFiles()]) {
      if (!matches(filePath)) continue;
      this.state.detachFile(filePath);
      needsUpdate = true;
    }

    if (needsUpdate) {
      this.refreshCurrentNoteChip();
    }
  }

  // ========================================
  // MCP Server Support
  // ========================================

  setMcpManager(manager: McpServerManager | null): void {
    this.mentionDropdown.setMcpManager(manager);
  }

  setAgentService(agentService: AgentMentionProvider | null): void {
    this.mentionDropdown.setAgentService(agentService);
  }

  setOnMcpMentionChange(callback: (servers: Set<string>) => void): void {
    this.onMcpMentionChange = callback;
  }

  /**
   * Pre-scans external context paths in the background to warm the cache.
   * Should be called when external context paths are added/changed.
   */
  preScanExternalContexts(): void {
    this.mentionDropdown.preScanExternalContexts();
  }

  getMentionedMcpServers(): Set<string> {
    return this.state.getMentionedMcpServers();
  }

  clearMcpMentions(): void {
    this.state.clearMcpMentions();
  }

  updateMcpMentionsFromText(text: string): void {
    this.mentionDropdown.updateMcpMentionsFromText(text);
  }

  private isLocalFocus(): boolean {
    const doc = this.app.workspace.getMostRecentLeaf?.()?.view?.containerEl?.ownerDocument;
    return !doc || doc === this.inputEl.ownerDocument;
  }

  private reconcileCurrentNote(file: TFile | null, isFileOpen: boolean): void {
    if (!this.isLocalFocus()) return;
    if (this.draftEvents) return;
    if (isFileOpen && file?.path) this.suppressFocusedNote = false;
    if (this.suppressFocusedNote) return;
    if (this.callbacks.getAutoAttachFocusedNote?.() === false) return;
    if (isFileOpen && !file?.path) return;

    if (file && file.path !== this.dismissedNote) this.dismissedNote = null;
    const next = file?.path && file.path !== this.dismissedNote && this.getExcludedTagState(file) === 'not-excluded'
      ? file.path
      : null;
    const previous = this.currentNotePath;
    if (previous === next) return;
    if (previous && !this.manualFiles.has(previous)) this.state.detachFile(previous);
    this.currentNotePath = next;
    if (next) this.state.attachFile(next);
    this.state.markCurrentNoteChanged();
    this.callbacks.onCurrentNoteChanged?.(next);
    this.refreshCurrentNoteChip();
  }

  private getExcludedTagState(file: TFile): ExcludedTagState {
    const excludedTags = this.callbacks.getExcludedTags();
    if (excludedTags.length === 0) return 'not-excluded';

    const cache = this.app.metadataCache.getFileCache(file);
    // Non-Markdown vault files do not carry note tags when Obsidian has no
    // metadata cache entry for them. Keep Markdown fail-closed until its cache
    // resolves, but allow PDFs, canvases, bases, and images to follow the
    // active editor even when their cache is unavailable.
    if (!cache) return file.extension.toLocaleLowerCase() === 'md' ? 'unknown' : 'not-excluded';

    const fileTags: string[] = [];

    if (cache.frontmatter?.tags) {
      const fmTags: unknown = cache.frontmatter.tags;
      if (Array.isArray(fmTags)) {
        fileTags.push(...fmTags.filter((tag): tag is string => typeof tag === 'string').map((tag) => tag.replace(/^#/, '')));
      } else if (typeof fmTags === 'string') {
        fileTags.push(fmTags.replace(/^#/, ''));
      }
    }

    if (cache.tags) {
      fileTags.push(...cache.tags.map(t => t.tag.replace(/^#/, '')));
    }

    const normalizedExcluded = new Set(excludedTags.map(tag => tag.replace(/^#/, '').toLowerCase()));
    return fileTags.some(tag => normalizedExcluded.has(tag.toLowerCase())) ? 'excluded' : 'not-excluded';
  }
}
