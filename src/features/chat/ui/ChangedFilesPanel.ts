import { h } from 'preact';

import type { ChatMessage, DiffLine } from '../../../core/types';
import { createPreactRoot, type PreactRoot } from '../../../shared/ui/PreactRoot';
import type { DiffNote } from '../../../utils/diffNotes';
import type { FileUndoReceipt } from '../sessions/FileEditUndo';
import { getFileParentLabels } from '../utils/activityFilePath';
import { type ChangedFileRowModel, ChangedFilesPanelView } from './ChangedFilesPanelView';
import type { ChangedFileUndo } from './changedFilesSummary';
import { type ChangedFileSummary, collectChangedFiles, snapshotDiffLines } from './changedFilesSummary';

export interface ChangedFilesPanelCallbacks {
  undo?: ChangedFileUndo;
  onOpenFile: (path: string) => void;
  onJumpToMessage?: (messageId: string, toolId: string) => void;
  onAddDiffNote?: (note: DiffNote) => void;
  onExpandedChange?: (expanded: boolean) => void;
}

let nextListId = 1;

interface FileEntryState {
  file: ChangedFileSummary;
  diffId?: string;
  expanded: boolean;
  revealState: { visibleRows: number };
  preview: DiffLine[] | null;
  undoing: boolean;
}

function fileRevisionSignature(file: ChangedFileSummary): string {
  return [file.editCount, file.added, file.removed, file.latestMessageId, file.latestToolId].join(':');
}

function canReusePreview(entry: FileEntryState, next: ChangedFileSummary): boolean {
  const file = entry.file;
  if (file.undo !== next.undo || file.editCount !== next.editCount || file.added !== next.added || file.removed !== next.removed
    || file.hasDiffStats !== next.hasDiffStats || file.latestMessageId !== next.latestMessageId
    || file.latestToolId !== next.latestToolId) return false;
  if (!entry.preview) return Boolean(file.diffChunks.length) === Boolean(next.diffChunks.length);

  let index = 0;
  for (const chunk of next.diffChunks) {
    for (const line of chunk) {
      const old = entry.preview[index++];
      if (!old || old.type !== line.type || old.text !== line.text
        || old.oldLineNum !== line.oldLineNum || old.newLineNum !== line.newLineNum) return false;
    }
  }
  return index === entry.preview.length;
}

/**
 * Compact collapsible review strip above the composer summarizing all files
 * modified in the current conversation, with direct note opening, review tracking,
 * inline diff notes, and jump-to-edit.
 */
export class ChangedFilesPanel {
  private readonly callbacks: ChangedFilesPanelCallbacks;
  private hostEl: HTMLElement | null = null;
  private root: PreactRoot | null = null;
  private listId = '';
  private isExpanded = false;
  private readonly entries = new Map<string, FileEntryState>();
  private readonly reviewedRevisions = new Map<string, string>();
  private currentFiles: ChangedFileSummary[] = [];
  private totalAdded = 0;
  private totalRemoved = 0;
  private hasDiffStats = false;
  private conversationId: string | null = null;
  private lastMessages: readonly ChatMessage[] = [];
  private reversibleReceipts: FileUndoReceipt[] = [];
  private undoingAll = false;
  private pendingRowsRefresh = false;

  constructor(callbacks: ChangedFilesPanelCallbacks) {
    this.callbacks = callbacks;
  }

  mount(containerEl: HTMLElement, beforeEl?: Node | null): void {
    this.destroy();
    this.listId = `claudian-changed-files-list-${nextListId++}`;

    const hostEl = containerEl.createDiv({ cls: 'claudian-changed-files-host' });
    if (beforeEl && beforeEl.parentElement === containerEl) {
      containerEl.insertBefore(hostEl, beforeEl);
    }
    this.hostEl = hostEl;
    this.root = createPreactRoot(hostEl);
    this.render();
  }

  update(messages: readonly ChatMessage[], conversationId: string | null = null): void {
    if (!this.root) return;

    this.lastMessages = messages;
    const collection = collectChangedFiles(messages, this.callbacks.undo);
    if (!collection.files.length && this.currentFiles.length === 0) return;

    if (this.conversationId !== conversationId || collection.files.length === 0) {
      this.entries.clear();
      this.reviewedRevisions.clear();
      this.currentFiles = [];
      this.totalAdded = 0;
      this.totalRemoved = 0;
      this.hasDiffStats = false;
      this.reversibleReceipts = [];
      this.isExpanded = false;
      this.pendingRowsRefresh = false;
      this.conversationId = conversationId;
    }

    if (collection.files.length === 0) {
      this.render();
      return;
    }

    const { files, totalAdded, totalRemoved, hasDiffStats } = collection;
    this.currentFiles = files;
    this.totalAdded = totalAdded;
    this.totalRemoved = totalRemoved;
    this.hasDiffStats = hasDiffStats;
    this.reconcileReviewedRevisions(files);
    this.reversibleReceipts = files.flatMap(file => (file.undo ? [file.undo] : []));

    if (this.entries.size) {
      const paths = new Set(files.map(file => file.path));
      for (const path of this.entries.keys()) {
        if (!paths.has(path)) this.entries.delete(path);
      }
    }

    this.pendingRowsRefresh = true;
    if (this.isExpanded) {
      this.syncEntriesFromCurrentFiles();
    }
    this.render();
  }

  clear(): void {
    this.update([]);
  }

  /** Collapses the drawer without firing expansion callbacks. */
  collapse(): void {
    if (!this.isExpanded) return;
    this.isExpanded = false;
    this.render();
  }

  destroy(): void {
    this.root?.unmount();
    this.root = null;
    this.hostEl?.remove();
    this.hostEl = null;
    this.isExpanded = false;
    this.entries.clear();
    this.reviewedRevisions.clear();
    this.currentFiles = [];
    this.totalAdded = 0;
    this.totalRemoved = 0;
    this.hasDiffStats = false;
    this.lastMessages = [];
    this.reversibleReceipts = [];
    this.undoingAll = false;
    this.pendingRowsRefresh = false;
    this.conversationId = null;
  }

  private syncEntriesFromCurrentFiles(): void {
    this.pendingRowsRefresh = false;
    for (const file of this.currentFiles) {
      const existing = this.entries.get(file.path);
      const hasDiff = file.diffChunks.length > 0;
      if (!existing) {
        this.entries.set(file.path, {
          file,
          diffId: hasDiff ? `claudian-changed-files-diff-${nextListId++}` : undefined,
          expanded: false,
          revealState: { visibleRows: 0 },
          preview: null,
          undoing: false,
        });
        continue;
      }
      if (!canReusePreview(existing, file)) {
        const nextPreview = existing.expanded && hasDiff ? snapshotDiffLines(file) : null;
        this.entries.set(file.path, {
          file,
          diffId: hasDiff ? (existing.diffId ?? `claudian-changed-files-diff-${nextListId++}`) : undefined,
          expanded: hasDiff ? existing.expanded : false,
          revealState: existing.revealState,
          preview: nextPreview,
          undoing: existing.undoing,
        });
      } else {
        existing.file = file;
      }
    }
  }

  private isFileReviewed(file: ChangedFileSummary): boolean {
    return this.reviewedRevisions.get(file.path) === fileRevisionSignature(file);
  }

  private reconcileReviewedRevisions(files: readonly ChangedFileSummary[]): void {
    const activeRevisions = new Map(files.map(file => [file.path, fileRevisionSignature(file)]));
    for (const [path, revision] of this.reviewedRevisions) {
      if (activeRevisions.get(path) !== revision) {
        this.reviewedRevisions.delete(path);
      }
    }
  }

  private readonly handleToggleExpanded = (): void => {
    this.isExpanded = !this.isExpanded;
    if (this.isExpanded && this.pendingRowsRefresh) {
      this.syncEntriesFromCurrentFiles();
    }
    this.render();
    this.callbacks.onExpandedChange?.(this.isExpanded);
  };

  private readonly handleToggleFileExpanded = (path: string): void => {
    const entry = this.entries.get(path);
    if (!entry) return;
    entry.expanded = !entry.expanded;
    if (entry.expanded && !entry.preview && entry.file.diffChunks.length > 0) {
      entry.preview = snapshotDiffLines(entry.file);
    }
    this.render();
  };

  private readonly handleToggleReviewed = (path: string): void => {
    const entry = this.entries.get(path);
    if (!entry) return;
    const nextReviewed = !this.isFileReviewed(entry.file);
    if (nextReviewed) {
      this.reviewedRevisions.set(path, fileRevisionSignature(entry.file));
      entry.expanded = false;
    } else {
      this.reviewedRevisions.delete(path);
    }
    this.render();
  };

  private readonly handleUndoAll = (buttonEl: HTMLButtonElement): void => {
    const undo = this.callbacks.undo;
    if (!undo?.restoreAll || this.undoingAll || this.reversibleReceipts.length < 2) return;
    const batch = [...this.reversibleReceipts];
    this.undoingAll = true;
    this.render();
    void undo.restoreAll(batch).then(restored => {
      if (!restored.length) return;
      const hadFocus = buttonEl.ownerDocument.activeElement === buttonEl;
      this.update(this.lastMessages, this.conversationId);
      if (hadFocus && this.reversibleReceipts.length < 2) {
        this.hostEl?.querySelector<HTMLButtonElement>('.claudian-changed-files-header')?.focus();
      }
    }).finally(() => {
      this.undoingAll = false;
      this.render();
    });
  };

  private readonly handleUndoFile = (
    path: string,
    receipt: FileUndoReceipt,
    buttonEl: HTMLButtonElement,
  ): void => {
    const undo = this.callbacks.undo;
    const entry = this.entries.get(path);
    if (!undo || !entry || entry.undoing) return;
    entry.undoing = true;
    this.render();
    void undo.restore(receipt).then(restored => {
      if (!restored) return;
      const hadFocus = buttonEl.ownerDocument.activeElement === buttonEl;
      if (this.entries.get(path) === entry) {
        entry.file = { ...entry.file, undo: undefined };
      }
      this.reversibleReceipts = this.reversibleReceipts.filter(item => item !== receipt);
      this.render();
      if (hadFocus) {
        const entryEl = buttonEl.closest('.claudian-changed-files-entry');
        const nextBtn = entryEl?.querySelector<HTMLButtonElement>('.claudian-changed-files-actions button')
          ?? entryEl?.querySelector<HTMLButtonElement>('.claudian-changed-files-file');
        nextBtn?.focus();
      }
    }).finally(() => {
      if (this.entries.get(path) === entry) {
        entry.undoing = false;
        this.render();
      }
    });
  };

  private render(): void {
    if (!this.root) return;
    const parents = this.isExpanded ? getFileParentLabels(this.currentFiles.map(file => file.path)) : null;
    let reviewedCount = 0;
    const rows: ChangedFileRowModel[] = [];

    for (const file of this.currentFiles) {
      const reviewed = this.isFileReviewed(file);
      if (reviewed) reviewedCount++;
      if (!this.isExpanded) continue;
      const entry = this.entries.get(file.path);
      if (!entry) continue;
      rows.push({
        file: entry.file,
        parentLabel: parents?.get(file.path) ?? '',
        expanded: entry.expanded,
        reviewed,
        diffId: entry.diffId,
        preview: entry.preview,
        revealState: entry.revealState,
        undoing: entry.undoing,
      });
    }

    const showUndoAll = Boolean(this.callbacks.undo?.restoreAll) && this.reversibleReceipts.length >= 2;
    this.root.render(h(ChangedFilesPanelView, {
      listId: this.listId,
      visible: this.currentFiles.length > 0,
      expanded: this.isExpanded,
      fileCount: this.currentFiles.length,
      totalAdded: this.totalAdded,
      totalRemoved: this.totalRemoved,
      hasDiffStats: this.hasDiffStats,
      reviewedCount,
      showUndoAll,
      reversibleCount: this.reversibleReceipts.length,
      undoingAll: this.undoingAll,
      rows,
      hasJumpToMessage: Boolean(this.callbacks.onJumpToMessage),
      onToggleExpanded: this.handleToggleExpanded,
      onUndoAll: this.handleUndoAll,
      onToggleFileExpanded: this.handleToggleFileExpanded,
      onOpenFile: this.callbacks.onOpenFile,
      onToggleReviewed: this.handleToggleReviewed,
      onUndoFile: this.handleUndoFile,
      onJumpToMessage: this.callbacks.onJumpToMessage,
      onAddDiffNote: this.callbacks.onAddDiffNote,
    }));
  }
}
