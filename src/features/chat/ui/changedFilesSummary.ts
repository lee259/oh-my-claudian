import { isWriteEditTool, TOOL_APPLY_PATCH, TOOL_NOTEBOOK_EDIT, TOOL_READ } from '../../../core/tools/toolNames';
import type { ChatMessage, DiffLine, ToolCallInfo } from '../../../core/types';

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

function extractEditedFilePath(toolCall: ToolCallInfo): string | undefined {
  const presentationName = toolCall.presentation?.name;
  const raw = presentationName === TOOL_READ || (presentationName !== undefined && isWriteEditTool(presentationName))
    ? toolCall.presentation?.summary
    : (toolCall.input?.file_path ?? toolCall.input?.notebook_path);
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed ? trimmed.replace(/:\d+(?:-\d+)?$/, '') : undefined;
}

function isCompletedFileEdit(toolCall: ToolCallInfo): boolean {
  if (toolCall.status !== 'completed') return false;
  if (toolCall.presentation?.countsAsActivity === false) return false;
  const effectiveName = toolCall.presentation?.name ?? toolCall.name;
  return isWriteEditTool(toolCall.name)
    || toolCall.name === TOOL_APPLY_PATCH
    || toolCall.name === TOOL_NOTEBOOK_EDIT
    || isWriteEditTool(effectiveName);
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
      if (!isCompletedFileEdit(toolCall)) continue;
      const path = extractEditedFilePath(toolCall);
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
