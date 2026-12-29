import { useLayoutEffect, useRef } from 'preact/hooks';

import type { DiffLine } from '@/core/types';
import { t } from '@/i18n/i18n';
import { ObsidianIcon } from '@/shared/ui/ObsidianIcon';
import type { DiffNote } from '@/utils/diffNotes';

import { renderDiffContent } from '../rendering/DiffRenderer';
import type { FileUndoReceipt } from '../sessions/FileEditUndo';
import { getFileBasename } from '../utils/activityFilePath';
import type { ChangedFileSummary } from './changedFilesSummary';

export interface ChangedFileRowModel {
  file: ChangedFileSummary;
  parentLabel: string;
  expanded: boolean;
  reviewed: boolean;
  diffId?: string;
  preview: DiffLine[] | null;
  revealState: { visibleRows: number };
  undoing: boolean;
}

export interface ChangedFilesPanelViewProps {
  listId: string;
  visible: boolean;
  expanded: boolean;
  fileCount: number;
  totalAdded: number;
  totalRemoved: number;
  hasDiffStats: boolean;
  reviewedCount: number;
  showUndoAll: boolean;
  reversibleCount: number;
  undoingAll: boolean;
  rows: readonly ChangedFileRowModel[];
  hasJumpToMessage: boolean;
  onToggleExpanded: () => void;
  onUndoAll: (buttonEl: HTMLButtonElement) => void;
  onToggleFileExpanded: (path: string) => void;
  onOpenFile: (path: string) => void;
  onToggleReviewed: (path: string) => void;
  onUndoFile: (path: string, receipt: FileUndoReceipt, buttonEl: HTMLButtonElement) => void;
  onJumpToMessage?: (messageId: string, toolId: string) => void;
  onAddDiffNote?: (note: DiffNote) => void;
}

function DiffStats({ added, removed }: { added: number; removed: number }) {
  return (
    <span className="claudian-changed-files-stats">
      <span className="claudian-changed-files-added">{`+${added}`}</span>
      <span className="claudian-changed-files-removed">{`-${removed}`}</span>
    </span>
  );
}

function ChangedFileDiffPreview({
  diffId,
  filePath,
  expanded,
  preview,
  revealState,
  onAddDiffNote,
}: {
  diffId: string;
  filePath: string;
  expanded: boolean;
  preview: DiffLine[] | null;
  revealState: { visibleRows: number };
  onAddDiffNote?: (note: DiffNote) => void;
}) {
  const diffRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const el = diffRef.current;
    if (!el || !expanded || !preview) return;
    const noteTarget = onAddDiffNote && filePath
      ? { filePath, onAddNote: onAddDiffNote }
      : undefined;
    renderDiffContent(el, preview, 3, noteTarget, undefined, undefined, revealState);
  }, [expanded, preview, filePath, onAddDiffNote, revealState]);

  return (
    <div
      ref={diffRef}
      id={diffId}
      className="claudian-changed-files-diff"
      hidden={!expanded}
    />
  );
}

export function ChangedFilesPanelView({
  listId,
  visible,
  expanded,
  fileCount,
  totalAdded,
  totalRemoved,
  hasDiffStats,
  reviewedCount,
  showUndoAll,
  reversibleCount,
  undoingAll,
  rows,
  hasJumpToMessage,
  onToggleExpanded,
  onUndoAll,
  onToggleFileExpanded,
  onOpenFile,
  onToggleReviewed,
  onUndoFile,
  onJumpToMessage,
  onAddDiffNote,
}: ChangedFilesPanelViewProps) {
  const headerLabel = fileCount > 0
    ? t(fileCount === 1 ? 'chat.activity.editedOne' : 'chat.activity.editedMany', { count: fileCount })
    : '';
  const allReviewed = fileCount > 0 && reviewedCount === fileCount;

  return (
    <div className={`claudian-changed-files${visible ? '' : ' claudian-hidden'}`}>
      <div className="claudian-changed-files-header-row">
        <button
          type="button"
          className="claudian-changed-files-header"
          aria-expanded={expanded ? 'true' : 'false'}
          aria-controls={listId}
          onClick={onToggleExpanded}
        >
          <span className="claudian-changed-files-label">{headerLabel}</span>
          <span className="claudian-changed-files-header-stats">
            {hasDiffStats && <DiffStats added={totalAdded} removed={totalRemoved} />}
          </span>
          <span
            className={`claudian-changed-files-progress${reviewedCount > 0 ? '' : ' claudian-hidden'}${allReviewed ? ' is-complete' : ''}`}
          >
            {reviewedCount > 0 ? t('chat.fileReview.progress', { reviewed: reviewedCount, total: fileCount }) : ''}
          </span>
          <span className="claudian-changed-files-chevron" aria-hidden="true">
            <ObsidianIcon icon={expanded ? 'chevron-down' : 'chevron-right'} />
          </span>
        </button>

        <button
          type="button"
          className={`claudian-changed-files-revert-all${showUndoAll ? '' : ' claudian-hidden'}`}
          hidden={!showUndoAll}
          disabled={undoingAll}
          aria-label={showUndoAll ? t('chat.fileUndo.undoAllAriaLabel', { count: reversibleCount }) : undefined}
          data-tooltip-position="top"
          onClick={(event) => onUndoAll(event.currentTarget)}
        >
          <span className="claudian-changed-files-revert-all-icon" aria-hidden="true">
            <ObsidianIcon icon="rotate-ccw" />
          </span>
          <span className="claudian-changed-files-revert-all-label">
            {t('chat.fileUndo.actionAll')}
          </span>
        </button>
      </div>

      <div id={listId} className="claudian-changed-files-list" hidden={!expanded}>
        {expanded && rows.map((row) => {
          const { file } = row;
          const hasDiff = file.diffChunks.length > 0;
          return (
            <div
              key={file.path}
              className={`claudian-changed-files-entry${row.reviewed ? ' is-reviewed' : ''}`}
            >
              <div className="claudian-changed-files-item">
                <button
                  type="button"
                  className="claudian-changed-files-file"
                  aria-label={file.path}
                  data-tooltip-position="top"
                  aria-expanded={hasDiff ? (row.expanded ? 'true' : 'false') : undefined}
                  aria-controls={hasDiff ? row.diffId : undefined}
                  onClick={() => (hasDiff ? onToggleFileExpanded(file.path) : onOpenFile(file.path))}
                >
                  {hasDiff && (
                    <span className="claudian-changed-files-file-chevron" aria-hidden="true">
                      <ObsidianIcon icon={row.expanded ? 'chevron-down' : 'chevron-right'} />
                    </span>
                  )}
                  <span className="claudian-changed-files-file-icon" aria-hidden="true">
                    <ObsidianIcon icon="file-text" />
                  </span>
                  <span className="claudian-changed-files-file-name">
                    {getFileBasename(file.path)}
                  </span>
                  <span className="claudian-changed-files-file-parent">
                    {row.parentLabel}
                  </span>
                  {file.editCount > 1 && (
                    <span className="claudian-changed-files-edit-count">
                      {`×${file.editCount}`}
                    </span>
                  )}
                  {file.hasDiffStats && <DiffStats added={file.added} removed={file.removed} />}
                </button>

                <div className="claudian-changed-files-actions">
                  {hasDiff && (
                    <button
                      type="button"
                      className="claudian-changed-files-action"
                      aria-label={`${t('chat.saveNote.open')} ${file.path}`}
                      data-tooltip-position="top"
                      onClick={() => onOpenFile(file.path)}
                    >
                      <ObsidianIcon icon="external-link" />
                    </button>
                  )}

                  <button
                    type="button"
                    className={`claudian-changed-files-action claudian-changed-files-review${row.reviewed ? ' is-reviewed' : ''}`}
                    aria-pressed={row.reviewed ? 'true' : 'false'}
                    aria-label={t(
                      row.reviewed ? 'chat.fileReview.markUnreviewed' : 'chat.fileReview.markReviewed',
                      { path: file.path },
                    )}
                    data-tooltip-position="top"
                    onClick={() => onToggleReviewed(file.path)}
                  >
                    <ObsidianIcon icon={row.reviewed ? 'circle-check' : 'check'} />
                  </button>

                  {file.undo && (
                    <button
                      type="button"
                      className="claudian-changed-files-action claudian-changed-files-revert"
                      disabled={row.undoing}
                      aria-label={t('chat.fileUndo.label', { path: file.path })}
                      data-tooltip-position="top"
                      onClick={(event) => onUndoFile(file.path, file.undo!, event.currentTarget)}
                    >
                      <ObsidianIcon icon="rotate-ccw" />
                    </button>
                  )}

                  {hasJumpToMessage && (
                    <button
                      type="button"
                      className="claudian-changed-files-action claudian-changed-files-jump"
                      aria-label={t('chat.quote.jumpToSource')}
                      data-tooltip-position="top"
                      onClick={() => onJumpToMessage?.(file.latestMessageId, file.latestToolId)}
                    >
                      <ObsidianIcon icon="message-square" />
                    </button>
                  )}
                </div>
              </div>

              {hasDiff && row.diffId && (
                <ChangedFileDiffPreview
                  diffId={row.diffId}
                  filePath={file.path}
                  expanded={row.expanded}
                  preview={row.preview}
                  revealState={row.revealState}
                  onAddDiffNote={onAddDiffNote}
                />
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
