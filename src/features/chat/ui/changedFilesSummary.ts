import { TOOL_APPLY_PATCH } from '../../../core/tools/toolNames';
import type { ChatMessage, DiffLine, DiffStats, ToolCallInfo } from '../../../core/types';
import { type ApplyPatchFileDiff, parseApplyPatchDiffs, parseFileUpdateChangeDiffs } from '../../../utils/diff';
import type { FileUndoReceipt } from '../sessions/FileEditUndo';
import { classifyFileActivity, extractActivityFilePath } from '../utils/activityFilePath';

export interface ChangedFileUndo {
  resolve(path: string): string | null;
  lookup(path: string, tool: ToolCallInfo): FileUndoReceipt | null;
  reverted(tool: ToolCallInfo, path?: string): boolean;
  restore(receipt: FileUndoReceipt): Promise<boolean>;
  restoreAll?: (receipts: readonly FileUndoReceipt[]) => Promise<readonly FileUndoReceipt[]>;
}

export interface ChangedFileSummary {
  undo?: FileUndoReceipt;
  path: string;
  editCount: number;
  added: number;
  removed: number;
  hasDiffStats: boolean;
  // Borrow nonempty edit chunks until the user opens this file's preview.
  diffChunks: (readonly DiffLine[])[];
  latestMessageId: string;
  latestToolId: string;
}

export function snapshotDiffLines(file: ChangedFileSummary): DiffLine[] {
  const lines: DiffLine[] = [];
  for (const chunk of file.diffChunks) {
    for (const line of chunk) lines.push({ ...line });
  }
  return lines;
}

export interface ChangedFilesCollection {
  files: ChangedFileSummary[];
  totalAdded: number;
  totalRemoved: number;
  hasDiffStats: boolean;
}

interface EditedFileEntry {
  displayPath: string;
  stats?: DiffStats;
  diffLines?: readonly DiffLine[];
}

function parseApplyPatchEntries(toolCall: ToolCallInfo): ApplyPatchFileDiff[] {
  const fromChanges = parseFileUpdateChangeDiffs(toolCall.input?.changes);
  if (fromChanges.length > 0) return fromChanges;
  return typeof toolCall.input?.patch === 'string'
    ? parseApplyPatchDiffs(toolCall.input.patch)
    : [];
}

function extractEditedEntries(toolCall: ToolCallInfo): EditedFileEntry[] {
  if (toolCall.name === TOOL_APPLY_PATCH) {
    const patchDiffs = parseApplyPatchEntries(toolCall);
    if (patchDiffs.length > 0) {
      return patchDiffs
        .map((diff): EditedFileEntry | null => {
          const displayPath = (diff.movedTo ?? diff.filePath).trim();
          if (!displayPath) return null;
          const hasStats = diff.stats.added > 0 || diff.stats.removed > 0 || diff.diffLines.length > 0;
          return {
            displayPath,
            ...(hasStats ? { stats: diff.stats } : {}),
            ...(diff.diffLines.length > 0 ? { diffLines: diff.diffLines } : {}),
          };
        })
        .filter((entry): entry is EditedFileEntry => entry !== null);
    }
  }

  const displayPath = extractActivityFilePath(toolCall);
  if (!displayPath) return [];
  return [{
    displayPath,
    stats: toolCall.diffData?.stats,
    diffLines: toolCall.diffData?.diffLines,
  }];
}

/**
 * Aggregates completed file edits across a conversation's messages,
 * deduplicating repeated edits to the same file and ordering most recently
 * modified files first.
 */
export function collectChangedFiles(messages: readonly ChatMessage[], undo?: ChangedFileUndo): ChangedFilesCollection {
  const pending = new Map<string, number>();
  const byPath = new Map<string, ChangedFileSummary>();

  for (const msg of messages) {
    if (msg.role !== 'assistant' || !msg.toolCalls?.length) continue;
    for (const toolCall of msg.toolCalls) {
      if (classifyFileActivity(toolCall) !== 'edited') continue;
      const entries = extractEditedEntries(toolCall);
      for (const { displayPath, stats, diffLines } of entries) {
        const path = undo?.resolve(displayPath) ?? displayPath;
        let receipt: FileUndoReceipt | undefined;
        if (undo) {
          const count = undo.reverted(toolCall, path) ? 0 : (pending.get(path) ?? 0) + 1;
          pending.set(path, count);
          const latest = undo.lookup(path, toolCall);
          if (latest?.count === count) receipt = latest;
        }

        const existing = byPath.get(path);
        if (existing) {
          existing.undo = receipt;
          existing.editCount += 1;
          if (stats) {
            existing.added += stats.added;
            existing.removed += stats.removed;
            existing.hasDiffStats = true;
          }
          if (diffLines?.length) existing.diffChunks.push(diffLines);
          existing.latestMessageId = msg.id;
          existing.latestToolId = toolCall.id;
          // Move the file to the newest position without scanning the other paths.
          byPath.delete(path);
          byPath.set(path, existing);
        } else {
          byPath.set(path, {
            path,
            undo: receipt,
            editCount: 1,
            added: stats?.added ?? 0,
            removed: stats?.removed ?? 0,
            hasDiffStats: Boolean(stats),
            diffChunks: diffLines?.length ? [diffLines] : [],
            latestMessageId: msg.id,
            latestToolId: toolCall.id,
          });
        }
      }
    }
  }

  const files = Array.from(byPath.values()).reverse();
  let totalAdded = 0;
  let totalRemoved = 0;
  let hasDiffStats = false;
  for (const file of files) {
    if (file.hasDiffStats) {
      totalAdded += file.added;
      totalRemoved += file.removed;
      hasDiffStats = true;
    }
  }

  return { files, totalAdded, totalRemoved, hasDiffStats };
}
