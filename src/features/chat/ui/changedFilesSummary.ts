import type { ChatMessage, DiffLine } from '../../../core/types';
import { classifyFileActivity, extractActivityFilePath } from '../utils/activityFilePath';

export interface ChangedFileSummary {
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
export function collectChangedFiles(messages: readonly ChatMessage[]): ChangedFilesCollection {
  const byPath = new Map<string, ChangedFileSummary>();

  for (const msg of messages) {
    if (msg.role !== 'assistant' || !msg.toolCalls?.length) continue;
    for (const toolCall of msg.toolCalls) {
      if (classifyFileActivity(toolCall) !== 'edited') continue;
      const path = extractActivityFilePath(toolCall);
      if (!path) continue;

      const stats = toolCall.diffData?.stats;
      const diffLines = toolCall.diffData?.diffLines;
      const existing = byPath.get(path);
      if (existing) {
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
