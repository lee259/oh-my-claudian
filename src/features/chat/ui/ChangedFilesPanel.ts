import { setIcon } from 'obsidian';

import type { ChatMessage } from '../../../core/types';
import { t } from '../../../i18n/i18n';
import { renderDiffContent } from '../rendering/DiffRenderer';
import { type ChangedFilesCollection, collectChangedFiles } from './changedFilesSummary';

export interface ChangedFilesPanelCallbacks {
  onOpenFile: (path: string) => void;
  onJumpToMessage?: (messageId: string, toolId: string) => void;
}

let nextListId = 1;

function getFileBasename(filePath: string): string {
  const parts = filePath.split(/[/\\]/);
  return parts[parts.length - 1] || filePath;
}

function getCollectionSignature(collection: ChangedFilesCollection): string {
  if (collection.files.length === 0) return '';
  return collection.files
    .map(file => `${file.path}:${file.editCount}:${file.added}:${file.removed}:${file.diffLines.length}:${file.hasDiffStats ? 1 : 0}:${file.latestMessageId}:${file.latestToolId}`)
    .join('|');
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
  private labelEl: HTMLElement | null = null;
  private headerStatsEl: HTMLElement | null = null;
  private chevronEl: HTMLElement | null = null;
  private listEl: HTMLElement | null = null;
  private isExpanded = false;
  private lastSignature = '';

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
    const headerEl = panelEl.createEl('button', {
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
    this.labelEl = labelEl;
    this.headerStatsEl = headerStatsEl;
    this.chevronEl = chevronEl;
    this.listEl = listEl;
    this.isExpanded = false;
    this.lastSignature = '';
  }

  update(messages: readonly ChatMessage[]): void {
    if (!this.panelEl || !this.labelEl || !this.headerStatsEl || !this.listEl) return;

    const collection = collectChangedFiles(messages);
    const signature = getCollectionSignature(collection);
    if (signature === this.lastSignature) return;
    this.lastSignature = signature;

    if (collection.files.length === 0) {
      this.panelEl.addClass('claudian-hidden');
      this.setExpanded(false);
      this.listEl.empty();
      this.headerStatsEl.empty();
      return;
    }

    this.panelEl.removeClass('claudian-hidden');
    this.labelEl.setText(
      t(
        collection.files.length === 1 ? 'chat.activity.editedOne' : 'chat.activity.editedMany',
        { count: collection.files.length },
      ),
    );

    this.headerStatsEl.empty();
    if (collection.hasDiffStats) {
      renderStats(this.headerStatsEl, collection.totalAdded, collection.totalRemoved);
    }

    this.listEl.empty();
    for (const file of collection.files) {
      const entryEl = this.listEl.createDiv({ cls: 'claudian-changed-files-entry' });
      const rowEl = entryEl.createDiv({ cls: 'claudian-changed-files-item' });
      const hasDiff = file.diffLines.length > 0;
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
      if (fileChevron) setIcon(fileChevron, 'chevron-right');
      const fileIcon = fileBtn.createSpan({
        cls: 'claudian-changed-files-file-icon',
        attr: { 'aria-hidden': 'true' },
      });
      setIcon(fileIcon, 'file-text');
      fileBtn.createSpan({
        cls: 'claudian-changed-files-file-name',
        text: getFileBasename(file.path),
      });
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
        diffEl.hidden = true;
        let diffRendered = false;
        let diffExpanded = false;
        fileBtn.addEventListener('click', () => {
          diffExpanded = !diffExpanded;
          fileBtn.setAttribute('aria-expanded', String(diffExpanded));
          if (fileChevron) setIcon(fileChevron, diffExpanded ? 'chevron-down' : 'chevron-right');
          if (diffExpanded && !diffRendered) {
            diffRendered = true;
            renderDiffContent(diffEl, file.diffLines);
          }
          diffEl.hidden = !diffExpanded;
        });

        const openBtn = actionsEl.createEl('button', {
          cls: 'claudian-changed-files-action',
          attr: {
            type: 'button',
            'aria-label': `Open ${file.path}`,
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

      if (this.callbacks.onJumpToMessage) {
        const jumpBtn = actionsEl.createEl('button', {
          cls: 'claudian-changed-files-action claudian-changed-files-jump',
          attr: {
            type: 'button',
            'aria-label': t('chat.quote.jumpToSource'),
            'data-tooltip-position': 'top',
          },
        });
        setIcon(jumpBtn, 'corner-up-left');
        jumpBtn.addEventListener('click', () => {
          this.callbacks.onJumpToMessage?.(file.latestMessageId, file.latestToolId);
        });
      }
    }
  }

  clear(): void {
    this.update([]);
  }

  destroy(): void {
    this.panelEl?.remove();
    this.panelEl = null;
    this.headerEl = null;
    this.labelEl = null;
    this.headerStatsEl = null;
    this.chevronEl = null;
    this.listEl = null;
    this.isExpanded = false;
    this.lastSignature = '';
  }

  private setExpanded(expanded: boolean): void {
    this.isExpanded = expanded;
    this.headerEl?.setAttribute('aria-expanded', String(expanded));
    if (this.listEl) this.listEl.hidden = !expanded;
    if (this.chevronEl) {
      setIcon(this.chevronEl, expanded ? 'chevron-down' : 'chevron-right');
    }
  }
}
