import type { ChatMessage, DiffLine, ToolCallInfo } from '../../../core/types';
import type { FileUndoReceipt } from '../sessions/FileEditUndo';
import { classifyFileActivity, extractActivityFilePath } from '../utils/activityFilePath';

export interface ChangedFileUndo {
  resolve(path: string): string | null;
  lookup(path: string, tool: ToolCallInfo): FileUndoReceipt | null;
  reverted(tool: ToolCallInfo): boolean;
  restore(receipt: FileUndoReceipt): Promise<boolean>;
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
      const displayPath = extractActivityFilePath(toolCall);
      if (!displayPath) continue;
      const path = undo?.resolve(displayPath) ?? displayPath;
      let receipt: FileUndoReceipt | undefined;
      if (undo) {
        const count = undo.reverted(toolCall) ? 0 : (pending.get(path) ?? 0) + 1;
        pending.set(path, count);
        const latest = undo.lookup(path, toolCall);
        if (latest?.count === count) receipt = latest;
      }

      const stats = toolCall.diffData?.stats;
      const diffLines = toolCall.diffData?.diffLines;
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
