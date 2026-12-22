import { setIcon } from 'obsidian';

import type { ChatMessage, DiffLine } from '../../../core/types';
import { t } from '../../../i18n/i18n';
import { renderDiffContent } from '../rendering/DiffRenderer';
import type { FileUndoReceipt } from '../sessions/FileEditUndo';
import { getFileBasename, getFileParentLabels } from '../utils/activityFilePath';
import type { ChangedFileUndo } from './changedFilesSummary';
import { type ChangedFileSummary, collectChangedFiles, snapshotDiffLines } from './changedFilesSummary';

export interface ChangedFilesPanelCallbacks {
  undo?: ChangedFileUndo;
  onOpenFile: (path: string) => void;
  onJumpToMessage?: (messageId: string, toolId: string) => void;
}

let nextListId = 1;

interface FileEntry {
  parentLabel?: HTMLElement;
  el: HTMLElement;
  file: ChangedFileSummary;
  expanded: boolean;
  visibleRows: number;
  preview: DiffLine[] | null;
}

function canReuseEntry(entry: FileEntry, next: ChangedFileSummary): boolean {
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

function renderStats(parentEl: HTMLElement, added: number, removed: number): void {
  const statsEl = parentEl.createSpan({ cls: 'claudian-changed-files-stats' });
  statsEl.createSpan({ cls: 'claudian-changed-files-added', text: `+${added}` });
  statsEl.createSpan({ cls: 'claudian-changed-files-removed', text: `-${removed}` });
}

/**
 * Compact collapsible review strip above the composer summarizing all files
 * modified in the current conversation, with direct note opening and jump-to-edit.
 */
export class ChangedFilesPanel {
  private readonly callbacks: ChangedFilesPanelCallbacks;
  private panelEl: HTMLElement | null = null;
  private headerEl: HTMLButtonElement | null = null;
  private undoAllBtn: HTMLButtonElement | null = null;
  private labelEl: HTMLElement | null = null;
  private headerStatsEl: HTMLElement | null = null;
  private chevronEl: HTMLElement | null = null;
  private listEl: HTMLElement | null = null;
  private isExpanded = false;
  private readonly entries = new Map<string, FileEntry>();
  private conversationId: string | null = null;
  private headerSignature = '';
  private pendingFiles: ChangedFileSummary[] | null = null;
  private lastMessages: readonly ChatMessage[] = [];
  private reversibleReceipts: FileUndoReceipt[] = [];

  constructor(callbacks: ChangedFilesPanelCallbacks) {
    this.callbacks = callbacks;
  }

  mount(containerEl: HTMLElement, beforeEl?: Node | null): void {
    this.destroy();
    const listId = `claudian-changed-files-list-${nextListId++}`;

    const panelEl = containerEl.createDiv({ cls: 'claudian-changed-files claudian-hidden' });
    if (beforeEl && beforeEl.parentElement === containerEl) {
      containerEl.insertBefore(panelEl, beforeEl);
    }
    const headerRowEl = panelEl.createDiv({ cls: 'claudian-changed-files-header-row' });
    const headerEl = headerRowEl.createEl('button', {
      cls: 'claudian-changed-files-header',
      attr: {
        type: 'button',
        'aria-expanded': 'false',
        'aria-controls': listId,
      },
    });

    const labelEl = headerEl.createSpan({ cls: 'claudian-changed-files-label' });
    const headerStatsEl = headerEl.createSpan({ cls: 'claudian-changed-files-header-stats' });
    const chevronEl = headerEl.createSpan({
      cls: 'claudian-changed-files-chevron',
      attr: { 'aria-hidden': 'true' },
    });
    setIcon(chevronEl, 'chevron-right');

    const undoAllBtn = headerRowEl.createEl('button', {
      cls: 'claudian-changed-files-revert-all claudian-hidden',
      attr: {
        type: 'button',
        'data-tooltip-position': 'top',
      },
    });
    undoAllBtn.hidden = true;
    const undoAllIcon = undoAllBtn.createSpan({
      cls: 'claudian-changed-files-revert-all-icon',
      attr: { 'aria-hidden': 'true' },
    });
    setIcon(undoAllIcon, 'rotate-ccw');
    undoAllBtn.createSpan({
      cls: 'claudian-changed-files-revert-all-label',
      text: t('chat.fileUndo.actionAll'),
    });
    undoAllBtn.addEventListener('click', () => {
      const undo = this.callbacks.undo;
      if (!undo?.restoreAll || undoAllBtn.disabled || this.reversibleReceipts.length < 2) return;
      const batch = [...this.reversibleReceipts];
      undoAllBtn.disabled = true;
      void undo.restoreAll(batch).then(restored => {
        if (!restored.length) return;
        const hadFocus = undoAllBtn.ownerDocument.activeElement === undoAllBtn;
        this.update(this.lastMessages, this.conversationId);
        if (hadFocus && undoAllBtn.classList.contains('claudian-hidden')) {
          this.headerEl?.focus();
        }
      }).finally(() => {
        undoAllBtn.disabled = false;
      });
    });

    const listEl = panelEl.createDiv({
      cls: 'claudian-changed-files-list',
      attr: { id: listId },
    });
    listEl.hidden = true;

    headerEl.addEventListener('click', () => {
      this.setExpanded(!this.isExpanded);
    });

    this.panelEl = panelEl;
    this.headerEl = headerEl;
    this.undoAllBtn = undoAllBtn;
    this.labelEl = labelEl;
    this.headerStatsEl = headerStatsEl;
    this.chevronEl = chevronEl;
    this.listEl = listEl;
  }

  update(messages: readonly ChatMessage[], conversationId: string | null = null): void {
    if (!this.panelEl || !this.labelEl || !this.headerStatsEl || !this.listEl) return;

    this.lastMessages = messages;
    const collection = collectChangedFiles(messages, this.callbacks.undo);
    if (!collection.files.length && !this.headerSignature) return;
    if (this.conversationId !== conversationId || collection.files.length === 0) {
      this.pendingFiles = null;
      this.entries.clear();
      this.listEl.empty();
      this.setExpanded(false);
      this.conversationId = conversationId;
    }
    if (collection.files.length === 0) {
      this.panelEl.addClass('claudian-hidden');
      if (this.undoAllBtn) {
        this.undoAllBtn.addClass('claudian-hidden');
        this.undoAllBtn.hidden = true;
      }
      this.reversibleReceipts = [];
      this.headerStatsEl.empty();
      this.headerSignature = '';
      return;
    }

    const { files, totalAdded, totalRemoved, hasDiffStats } = collection;
    this.reversibleReceipts = files.flatMap(file => (file.undo ? [file.undo] : []));
    const showUndoAll = Boolean(this.callbacks.undo?.restoreAll) && this.reversibleReceipts.length >= 2;
    if (this.undoAllBtn) {
      this.undoAllBtn.toggleClass('claudian-hidden', !showUndoAll);
      this.undoAllBtn.hidden = !showUndoAll;
      if (showUndoAll) {
        this.undoAllBtn.setAttribute(
          'aria-label',
          t('chat.fileUndo.undoAllAriaLabel', { count: this.reversibleReceipts.length }),
        );
      }
    }

    const signature = [files.length, totalAdded, totalRemoved, hasDiffStats].join(':');
    if (signature !== this.headerSignature) {
      this.headerSignature = signature;
      this.panelEl.removeClass('claudian-hidden');
      this.labelEl.setText(t(files.length === 1 ? 'chat.activity.editedOne' : 'chat.activity.editedMany', { count: files.length }));
      this.headerStatsEl.empty();
      if (hasDiffStats) renderStats(this.headerStatsEl, totalAdded, totalRemoved);
    }

    if (this.entries.size) {
      const paths = new Set(files.map(file => file.path));
      for (const [path, entry] of this.entries) {
        if (paths.has(path)) continue;
        entry.el.remove();
        this.entries.delete(path);
      }
    }
    this.pendingFiles = files;
    if (this.isExpanded) this.renderPendingFiles();
  }

  private renderPendingFiles(): void {
    const list = this.listEl;
    const files = this.pendingFiles;
    if (!list || !files) return;
    this.pendingFiles = null;
    const parents = getFileParentLabels(files.map(file => file.path));
    files.forEach((file, index) => {
      let entry = this.entries.get(file.path);
      if (!entry || !canReuseEntry(entry, file)) {
        entry?.el.remove();
        entry = this.createEntry(list, file, entry?.expanded ?? false, entry?.visibleRows ?? 0);
        this.entries.set(file.path, entry);
      } else {
        entry.file.diffChunks = file.diffChunks;
      }
      const parent = parents.get(file.path) ?? '';
      if (entry.parentLabel && entry.parentLabel.textContent !== parent) entry.parentLabel.setText(parent);
      if (list.children[index] !== entry.el) list.insertBefore(entry.el, list.children[index]);
    });
  }

  private createEntry(list: HTMLElement, file: ChangedFileSummary, expanded: boolean, visibleRows: number): FileEntry {
    const entryEl = list.createDiv({ cls: 'claudian-changed-files-entry' });
    const entry: FileEntry = { el: entryEl, file, expanded: false, visibleRows, preview: null };
    const rowEl = entryEl.createDiv({ cls: 'claudian-changed-files-item' });
    const hasDiff = file.diffChunks.length > 0;
    const diffId = hasDiff ? `claudian-changed-files-diff-${nextListId++}` : undefined;

    const fileBtn = rowEl.createEl('button', {
      cls: 'claudian-changed-files-file',
      attr: {
        type: 'button',
        'aria-label': file.path,
        'data-tooltip-position': 'top',
        ...(hasDiff ? { 'aria-expanded': 'false', 'aria-controls': diffId! } : {}),
      },
    });
    const fileChevron = hasDiff
      ? fileBtn.createSpan({
        cls: 'claudian-changed-files-file-chevron',
        attr: { 'aria-hidden': 'true' },
      })
      : null;
    const fileIcon = fileBtn.createSpan({
      cls: 'claudian-changed-files-file-icon',
      attr: { 'aria-hidden': 'true' },
    });
    setIcon(fileIcon, 'file-text');
    fileBtn.createSpan({
      cls: 'claudian-changed-files-file-name',
      text: getFileBasename(file.path),
    });
    entry.parentLabel = fileBtn.createSpan({ cls: 'claudian-changed-files-file-parent' });
    if (file.editCount > 1) {
      fileBtn.createSpan({
        cls: 'claudian-changed-files-edit-count',
        text: `×${file.editCount}`,
      });
    }
    if (file.hasDiffStats) {
      renderStats(fileBtn, file.added, file.removed);
    }

    const actionsEl = rowEl.createDiv({ cls: 'claudian-changed-files-actions' });
    if (hasDiff) {
      const diffEl = entryEl.createDiv({
        cls: 'claudian-changed-files-diff',
        attr: { id: diffId! },
      });
      const setOpen = (open: boolean) => {
        entry.expanded = open;
        fileBtn.setAttribute('aria-expanded', String(open));
        if (fileChevron) setIcon(fileChevron, open ? 'chevron-down' : 'chevron-right');
        if (open && !entry.preview) {
          // Tool updates can mutate a diff line in place. Snapshot only previews the user opens.
          entry.preview = snapshotDiffLines(file);
          renderDiffContent(diffEl, entry.preview, 3, undefined, undefined, undefined, entry);
        }
        diffEl.hidden = !open;
      };
      setOpen(expanded);
      fileBtn.addEventListener('click', () => setOpen(!entry.expanded));

      const openBtn = actionsEl.createEl('button', {
        cls: 'claudian-changed-files-action',
        attr: {
          type: 'button',
          'aria-label': `${t('chat.saveNote.open')} ${file.path}`,
          'data-tooltip-position': 'top',
        },
      });
      setIcon(openBtn, 'external-link');
      openBtn.addEventListener('click', () => {
        this.callbacks.onOpenFile(file.path);
      });
    } else {
      fileBtn.addEventListener('click', () => {
        this.callbacks.onOpenFile(file.path);
      });
    }

    const { undo } = this.callbacks;
    const receipt = file.undo;
    if (undo && receipt) {
      const button = actionsEl.createEl('button', {
        cls: 'claudian-changed-files-action claudian-changed-files-revert',
        attr: {
          type: 'button',
          'aria-label': t('chat.fileUndo.label', { path: file.path }),
          'data-tooltip-position': 'top',
        },
      });
      setIcon(button, 'rotate-ccw');
      button.addEventListener('click', () => {
        if (button.disabled || this.entries.get(file.path) !== entry) return;
        button.disabled = true;
        void undo.restore(receipt).then(restored => {
          if (!restored) return;
          const hadFocus = button.ownerDocument.activeElement === button;
          button.remove();
          this.reversibleReceipts = this.reversibleReceipts.filter(item => item !== receipt);
          if (this.undoAllBtn && this.reversibleReceipts.length < 2) {
            this.undoAllBtn.addClass('claudian-hidden');
            this.undoAllBtn.hidden = true;
          }
          if (hadFocus) {
            (actionsEl.querySelector<HTMLButtonElement>('button') ?? fileBtn).focus();
          }
        }).finally(() => { button.disabled = false; });
      });
    }

    if (this.callbacks.onJumpToMessage) {
      const jumpBtn = actionsEl.createEl('button', {
        cls: 'claudian-changed-files-action claudian-changed-files-jump',
        attr: {
          type: 'button',
          'aria-label': t('chat.quote.jumpToSource'),
          'data-tooltip-position': 'top',
        },
      });
      setIcon(jumpBtn, 'message-square');
      jumpBtn.addEventListener('click', () => {
        this.callbacks.onJumpToMessage?.(file.latestMessageId, file.latestToolId);
      });
    }
    return entry;
  }

  clear(): void {
    this.update([]);
  }

  destroy(): void {
    this.panelEl?.remove();
    this.panelEl = null;
    this.headerEl = null;
    this.undoAllBtn = null;
    this.labelEl = null;
    this.headerStatsEl = null;
    this.chevronEl = null;
    this.listEl = null;
    this.isExpanded = false;
    this.headerSignature = '';
    this.pendingFiles = null;
    this.lastMessages = [];
    this.reversibleReceipts = [];
    this.entries.clear();
    this.conversationId = null;
  }

  private setExpanded(expanded: boolean): void {
    this.isExpanded = expanded;
    if (expanded) this.renderPendingFiles();
    this.headerEl?.setAttribute('aria-expanded', String(expanded));
    if (this.listEl) this.listEl.hidden = !expanded;
    if (this.chevronEl) {
      setIcon(this.chevronEl, expanded ? 'chevron-down' : 'chevron-right');
    }
  }
}
